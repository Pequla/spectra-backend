import { query } from '../db'
import { VariableService } from './variable.service'
import { IntegrationService } from './integration.service'
import { summarizeTraffic, trafficPrompt, trafficResponseSchema, parseTrafficResponse } from '../models/traffic.model'
export class WorkerService {
    static busy = false
    static analysisBusy = false
    static notificationBusy = false
    static sampled = 0
    static start() {
        void query("UPDATE traffic_analysis SET status='pending' WHERE status='running'").catch(console.error)
        void query("UPDATE notification SET status='pending' WHERE status='sending'").catch(console.error)
        setInterval(() => void this.tick().catch(console.error), 15000)
        setInterval(() => void this.processAnalysis().catch(console.error), 5000)
        setInterval(() => void this.processNotifications().catch(console.error), 5000)
    }
    static async processAnalysis() {
        if (this.analysisBusy)
            return
        this.analysisBusy = true
        try {
            await this.analyze(await VariableService.all())
        }
        finally {
            this.analysisBusy = false
        }
    }
    static async processNotifications() {
        if (this.notificationBusy)
            return
        this.notificationBusy = true
        try {
            await this.notify(await VariableService.all())
        }
        finally {
            this.notificationBusy = false
        }
    }
    static async tick() {
        if (this.busy)
            return
        this.busy = true
        try {
            const v = await VariableService.all()
            await query('DELETE FROM traffic_report WHERE created_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY) AND NOT EXISTS (SELECT 1 FROM traffic_analysis a WHERE a.traffic_report_id=traffic_report.traffic_report_id AND a.status IN (\'pending\',\'running\'))', [VariableService.number(v, 'traffic.retention.days', 30, 1, 3650)])
            const timeout = VariableService.number(v, 'node.timeout', 120), fresh = timeout + VariableService.number(v, 'node.scan.interval', 300)
            const offline = await query('SELECT n.node_id,n.group_id,n.name FROM node n JOIN `group` g ON g.group_id=n.group_id WHERE n.deleted_at IS NULL AND g.deleted_at IS NULL AND n.last_report_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND) AND NOT EXISTS (SELECT 1 FROM alert a WHERE a.node_id=n.node_id AND a.source=\'node\' AND a.resolved_at IS NULL)', [timeout])
            for (const n of offline)
                await IntegrationService.alert('node', `Node offline: ${n.name}`, 'Heartbeat timeout', 'medium', n.group_id, { nodeId: n.node_id })
            await query("UPDATE alert a JOIN node n ON n.node_id=a.node_id SET a.resolved_at=UTC_TIMESTAMP() WHERE a.source='node' AND a.resolved_at IS NULL AND n.last_report_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND)", [timeout])
            if (Date.now() - this.sampled >= VariableService.number(v, 'dashboard.statistic.interval', 300) * 1000) {
                await query('INSERT INTO group_statistic (group_id,sampled_at,active_devices,online_nodes) SELECT g.group_id,UTC_TIMESTAMP(),(SELECT COUNT(*) FROM address a JOIN network n ON n.network_id=a.network_id WHERE n.group_id=g.group_id AND n.deleted_at IS NULL AND a.deleted_at IS NULL AND a.tracking=1 AND EXISTS (SELECT 1 FROM address_observation o JOIN node nd ON nd.node_id=o.node_id WHERE o.address_id=a.address_id AND nd.group_id=n.group_id AND nd.deleted_at IS NULL AND o.online=1 AND o.observed_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND))),(SELECT COUNT(*) FROM node n WHERE n.group_id=g.group_id AND n.deleted_at IS NULL AND n.last_report_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND)) FROM `group` g WHERE g.deleted_at IS NULL', [fresh, timeout])
                this.sampled = Date.now()
            }
        }
        finally {
            this.busy = false
        }
    }
    static async analyze(v: Record<string, string>) {
        const [a] = await query("SELECT a.*,r.payload,r.packet_count,r.byte_count FROM traffic_analysis a JOIN traffic_report r ON r.traffic_report_id=a.traffic_report_id WHERE a.status='pending' ORDER BY a.created_at LIMIT 1")
        if (!a)
            return
        await query("UPDATE traffic_analysis SET status='running' WHERE traffic_analysis_id=?", [a.traffic_analysis_id])
        const start = Date.now()
        try {
            const payload = typeof a.payload === 'string' ? JSON.parse(a.payload) : a.payload
            const flows = Array.isArray(payload.flows) ? payload.flows : []
            const stats = summarizeTraffic(flows, a.packet_count, a.byte_count, a.started_at, a.ended_at)
            const findings = stats.findings
            const history = v['analysis.enabled'] === 'true' && v['analysis.ollama.url'] ? await query('SELECT r.started_at,r.ended_at,r.payload,r.packet_count,r.byte_count FROM traffic_report r WHERE r.node_id=? AND r.group_id=? AND r.ended_at<=? AND r.traffic_report_id<>? AND r.ended_at>=DATE_SUB(?,INTERVAL 30 MINUTE) ORDER BY r.ended_at DESC LIMIT 5', [a.node_id, a.group_id, a.started_at, a.traffic_report_id, a.started_at]) : []
            const recent = history.map((r: any) => {
                const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload
                const { sources, findings, ...totals } = summarizeTraffic(Array.isArray(p?.flows) ? p.flows : [], r.packet_count, r.byte_count, r.started_at, r.ended_at)
                return { ...totals, sources: sources.slice(0, 8), findings: findings.slice(0, 8), findingCount: findings.length }
            })
            let aiMetadata: Record<string, unknown> = {}
            let severity = findings.length ? 'medium' : 'info', summary = findings.length ? `**Possible scanning:** ${findings.slice(0, 3).map(f => `${f.srcIp} (${f.hosts} hosts, ${f.ports} ports)`).join(', ')}. Verify the source and destination services.` : 'No configured rule triggered.', model: string | null = null, modelVersion: string | null = null, raw: string | null = null, aiError: string | null = null, result: any = { findings }
            if (v['analysis.enabled'] === 'true' && v['analysis.ollama.url']) {
                model = v['analysis.ollama.model'] || 'gemma3:4b'
                try {
                    const response = await fetch(v['analysis.ollama.url'].replace(/\/$/, '') + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, stream: false, format: trafficResponseSchema, think: false, options: { temperature: 0.1, num_ctx: VariableService.number(v, 'analysis.context', 4096, 2048, 32768), num_predict: VariableService.number(v, 'analysis.output.tokens', 256, 128, 2048) }, prompt: trafficPrompt({ ...stats, sources: stats.sources.slice(0, 20) }, recent, flows) }), signal: AbortSignal.timeout(VariableService.number(v, 'analysis.timeout', 120, 1, 600) * 1000) })
                    if (!response.ok)
                        throw Error(`Ollama HTTP ${response.status}`)
                    const envelope = await response.text()
                    raw = envelope.slice(0, 1000000)
                    let data: any
                    try {
                        data = JSON.parse(envelope)
                    }
                    catch {
                        throw Error('Ollama HTTP response is not valid JSON')
                    }
                    raw = typeof data.response === 'string' ? data.response.slice(0, 1000000) : raw
                    aiMetadata = { done: data.done, doneReason: data.done_reason, promptEvalCount: data.prompt_eval_count, evalCount: data.eval_count, totalDuration: data.total_duration }
                    if (data.done_reason === 'length')
                        throw Error(`AI output truncated (eval_count=${data.eval_count ?? 'unknown'})`)
                    if (data.done === false)
                        throw Error('Ollama returned an unfinished response')
                    if (typeof data.response !== 'string')
                        throw Error('Ollama response field is missing')
                    const ai = parseTrafficResponse(raw)
                    result = { findings, ai, recent, aiMetadata }
                    summary = ai.summary.trim().slice(0, 1200)
                    if (findings.length)
                        summary = '**Rule finding:** Unusual unicast fan-out requires review.\n\n' + summary
                    const levels = ['info', 'low', 'medium', 'high', 'critical']
                    if (levels.indexOf(ai.severity) > levels.indexOf(severity))
                        severity = ai.severity
                    try {
                        const tags = await fetch(v['analysis.ollama.url'].replace(/\/$/, '') + '/api/tags', { signal: AbortSignal.timeout(5000) })
                        if (tags.ok) {
                            const metadata: any = await tags.json()
                            const match = metadata.models?.find((item: any) => item.name === model || item.model === model)
                            modelVersion = typeof match?.digest === 'string' ? match.digest.slice(0, 255) : null
                        }
                    }
                    catch { /* Digest is optional when the Ollama version does not expose it. */ }
                }
                catch (e: any) {
                    aiError = String(e.message).slice(0, 2000)
                    result = { findings, aiError, recent, aiMetadata }
                }
            }
            await query("UPDATE traffic_analysis SET status='completed',analysis_version='2.2',method=?,model=?,model_version=?,severity=?,summary=?,statistics=?,result=?,raw_response=?,error=?,duration_ms=?,completed_at=UTC_TIMESTAMP() WHERE traffic_analysis_id=?", [model && !aiError ? 'hybrid' : 'rules', model, modelVersion, severity, summary, JSON.stringify(stats), JSON.stringify(result), raw, aiError, Date.now() - start, a.traffic_analysis_id])
            if (['medium', 'high', 'critical'].includes(severity))
                await IntegrationService.alert('traffic', 'Traffic anomaly requires review', summary, severity, a.group_id, { nodeId: a.node_id, analysisId: a.traffic_analysis_id })
        }
        catch (e: any) {
            await query("UPDATE traffic_analysis SET status='failed',error=?,duration_ms=?,completed_at=UTC_TIMESTAMP() WHERE traffic_analysis_id=?", [String(e.message).slice(0, 2000), Date.now() - start, a.traffic_analysis_id])
        }
    }
    static async notify(v: Record<string, string>) {
        if (v['webhook.enabled'] !== 'true' || !v['webhook.url'])
            return
        const url = new URL(v['webhook.url'])
        if (url.protocol !== 'https:' || !['discord.com', 'discordapp.com'].includes(url.hostname) || !url.pathname.startsWith('/api/webhooks/'))
            return
        const [n] = await query("SELECT n.notification_id,n.attempts,a.title,a.message,a.severity FROM notification n JOIN alert a ON a.alert_id=n.alert_id WHERE n.status='pending' AND n.next_attempt_at<=UTC_TIMESTAMP() ORDER BY n.notification_id LIMIT 1")
        if (!n)
            return
        await query("UPDATE notification SET status='sending',attempts=attempts+1 WHERE notification_id=?", [n.notification_id])
        try {
            const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: `[${n.severity.toUpperCase()}] ${n.title}\n${n.message}`.slice(0, 1900), allowed_mentions: { parse: [] } }), redirect: 'error', signal: AbortSignal.timeout(15000) })
            if (!r.ok)
                throw Error(`Discord HTTP ${r.status}`)
            await query("UPDATE notification SET status='sent',sent_at=UTC_TIMESTAMP(),error=NULL WHERE notification_id=?", [n.notification_id])
        }
        catch (e: any) {
            await query('UPDATE notification SET status=?,error=?,next_attempt_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 60 SECOND) WHERE notification_id=?', [n.attempts >= 4 ? 'failed' : 'pending', String(e.message).slice(0, 1000), n.notification_id])
        }
    }
}
