import { query, AppDataSource } from '../db'
import { fail, text } from '../utils'
import { NodeService } from './node.service'
import { VariableService } from './variable.service'
import { createHash } from 'node:crypto'
import { verifyMilestoneSignature, normalizeMilestoneEvent } from '../models/milestone.model'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const date = (value: any) => {
    const d = new Date(value)
    if (!value || !Number.isFinite(d.getTime()))
        fail(400, 'INVALID_DATE')
    return d
}
const count = (value: any) => {
    if (!Number.isSafeInteger(value) || value < 0)
        fail(400, 'INVALID_COUNT')
    return value
}
export class IntegrationService {
    static async traffic(token: string, b: any) {
        const n = await NodeService.byToken(token)
        if (typeof b.reportUuid !== 'string' || !uuid.test(b.reportUuid) || !b.payload || typeof b.payload !== 'object')
            fail(400, 'INVALID_TRAFFIC_REPORT')
        const started = date(b.startedAt), ended = date(b.endedAt)
        if (ended < started)
            fail(400, 'INVALID_INTERVAL')
        const v = await VariableService.all()
        if (v['traffic.capture.enabled'] !== 'true')
            fail(409, 'CAPTURE_DISABLED')
        return AppDataSource.transaction(async (db) => {
            const r = await db.query('INSERT INTO traffic_report (node_id,group_id,report_uuid,started_at,ended_at,interface_name,packet_count,byte_count,payload) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE traffic_report_id=LAST_INSERT_ID(traffic_report_id)', [n.node_id, n.group_id, b.reportUuid, started, ended, b.interfaceName ? text(b.interfaceName) : null, count(b.packetCount), count(b.byteCount), JSON.stringify(b.payload)])
            const [existing] = await db.query('SELECT traffic_analysis_id FROM traffic_analysis WHERE traffic_report_id=?', [r.insertId])
            if (!existing)
                await db.query('INSERT INTO traffic_analysis (traffic_report_id,report_uuid,node_id,group_id,started_at,ended_at,method) VALUES (?,?,?,?,?,?,?)', [r.insertId, b.reportUuid, n.node_id, n.group_id, started, ended, v['analysis.enabled'] === 'true' ? 'hybrid' : 'rules'])
            return { accepted: true, reportId: r.insertId }
        })
    }
    static async alert(source: string, title: string, message: string, severity: string, groupId: number | null, related: {
        nodeId?: number
        addressId?: number
        analysisId?: number
        eventId?: number
    } = {}) {
        const fingerprint = createHash('sha256').update(JSON.stringify([source, title, groupId, related.addressId || related.nodeId])).digest('hex')
        const v = await VariableService.all(), cooldown = VariableService.number(v, 'alert.cooldown', 300)
        const [previous] = await query('SELECT alert_id FROM alert WHERE fingerprint=? AND created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND)', [fingerprint, cooldown])
        if (previous)
            return
        await AppDataSource.transaction(async (db) => {
            const r = await db.query('INSERT INTO alert (source,title,message,severity,group_id,node_id,address_id,traffic_analysis_id,cctv_event_id,fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?)', [source, title, message, severity, groupId, related.nodeId || null, related.addressId || null, related.analysisId || null, related.eventId || null, fingerprint])
            await db.query('INSERT INTO notification (alert_id) VALUES (?)', [r.insertId])
        })
    }
    static async cctv(signature: string, b: any, rawBody: Buffer) {
        const v = await VariableService.all(), token = v['cctv.webhook.token'] || ''
        if (!verifyMilestoneSignature(token, signature, rawBody))
            fail(401, 'INVALID_SIGNATURE')
        if (!b || typeof b !== 'object' || Array.isArray(b))
            fail(400, 'INVALID_EVENT')
        const original = b
        b = normalizeMilestoneEvent(b)
        const [system] = await query('SELECT cctv_system_id FROM cctv_system ORDER BY cctv_system_id LIMIT 1')
        const external = b.cameraId == null ? null : text(String(b.cameraId)), eventType = b.eventType == null ? null : text(String(b.eventType))
        const status = ['online', 'offline', 'error', 'unknown'].includes(b.status) ? b.status : 'unknown'
        const occurred = b.occurredAt ? date(b.occurredAt) : new Date()
        const result = await AppDataSource.transaction(async (db) => {
            let cameraId = null
            if (external) {
                const r = await db.query('INSERT INTO cctv_camera (cctv_system_id,external_id,name,status,last_event_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE cctv_camera_id=LAST_INSERT_ID(cctv_camera_id),name=COALESCE(VALUES(name),name),status=IF(VALUES(last_event_at)>=last_event_at AND VALUES(status)<>\'unknown\',VALUES(status),status),last_event_at=GREATEST(last_event_at,VALUES(last_event_at))', [system.cctv_system_id, external, b.cameraName ? text(b.cameraName) : null, status, occurred])
                cameraId = r.insertId
            }
            return db.query('INSERT INTO cctv_event (cctv_system_id,cctv_camera_id,external_id,event_type,occurred_at,payload) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE cctv_event_id=LAST_INSERT_ID(cctv_event_id)', [system.cctv_system_id, cameraId, b.eventId ? text(String(b.eventId)) : null, eventType, occurred, JSON.stringify(original)])
        })
        if (status === 'offline' || status === 'error')
            await this.alert('cctv', `Camera ${external || 'unknown'} ${status}`, String(b.cameraName || external || 'Unknown camera'), 'high', null, { eventId: result.insertId })
        return { accepted: true, eventId: result.insertId }
    }
}
