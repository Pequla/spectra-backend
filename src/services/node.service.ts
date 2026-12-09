import { randomUUID } from 'node:crypto'
import { query, camel, AppDataSource } from '../db'
import { fail, id, scope, requireGroup, text, flag } from '../utils'
import { VariableService } from './variable.service'
import { IntegrationService } from './integration.service'
export class NodeService {
    static async list(userId: number, search = '') {
        const v = await VariableService.all(), timeout = VariableService.number(v, 'node.timeout', 120)
        return (await query('SELECT n.node_id,n.group_id,n.name,n.address,n.last_report_at,n.created_at,n.updated_at,g.name AS group_name FROM node n JOIN `group` g ON g.group_id=n.group_id WHERE n.deleted_at IS NULL AND ' + scope('n') + ' AND CONCAT_WS(" ",n.name,g.name,n.address) LIKE ? ORDER BY n.name', [userId, `%${search}%`])).map((r: any) => ({ ...camel(r), online: Boolean(r.last_report_at && Date.now() - new Date(r.last_report_at).getTime() <= timeout * 1000) }))
    }
    static async get(nodeId: number, userId: number) {
        const [r] = await query('SELECT n.* FROM node n WHERE n.node_id=? AND n.deleted_at IS NULL AND ' + scope('n'), [nodeId, userId])
        if (!r)
            fail(404, 'NOT_FOUND')
        return camel(r)
    }
    static async create(body: any, userId: number) {
        const groupId = id(body.groupId), token = randomUUID()
        await requireGroup(groupId, userId)
        const r = await query('INSERT INTO node (group_id,name,token) VALUES (?,?,?)', [groupId, text(body.name), token])
        return { nodeId: r.insertId, token }
    }
    static async update(nodeId: number, userId: number, body: any) {
        await this.get(nodeId, userId)
        await query('UPDATE node SET name=? WHERE node_id=?', [text(body.name), nodeId])
    }
    static async delete(nodeId: number, userId: number) {
        await this.get(nodeId, userId)
        await query('UPDATE node SET deleted_at=UTC_TIMESTAMP() WHERE node_id=?', [nodeId])
    }
    static async byToken(token: string) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token))
            fail(401, 'INVALID_NODE')
        const [r] = await query('SELECT n.* FROM node n JOIN `group` g ON g.group_id=n.group_id WHERE n.token=? AND n.deleted_at IS NULL AND g.deleted_at IS NULL', [token])
        if (!r)
            fail(401, 'INVALID_NODE')
        return r
    }
    static async heartbeat(token: string, ip: string) {
        const n = await this.byToken(token)
        await query('UPDATE node SET last_report_at=UTC_TIMESTAMP(),address=? WHERE node_id=?', [ip, n.node_id])
        const v = await VariableService.all()
        return { nodeId: n.node_id, groupId: n.group_id, config: { reportInterval: VariableService.number(v, 'node.report.interval', 60), scanInterval: VariableService.number(v, 'node.scan.interval', 300), trafficEnabled: v['traffic.capture.enabled'] === 'true', trafficInterval: VariableService.number(v, 'traffic.report.interval', 60) }, addresses: (await query('SELECT a.address_id,a.value,a.mac,a.wol FROM address a JOIN network n ON n.network_id=a.network_id WHERE n.group_id=? AND n.deleted_at IS NULL AND a.deleted_at IS NULL AND a.tracking=1', [n.group_id])).map(camel) }
    }
    static async report(token: string, body: any) {
        const n = await this.byToken(token)
        if (!Array.isArray(body.report) || body.report.length > 10000)
            fail(400, 'INVALID_REPORT')
        const v = await VariableService.all(), fresh = VariableService.number(v, 'node.scan.interval', 300) + VariableService.number(v, 'node.timeout', 120)
        const transitions: {
            addressId: number
            label: string
            online: boolean
        }[] = []
        await AppDataSource.transaction(async (db) => {
            for (const item of [...body.report].sort((a, b) => Number(a.addressId) - Number(b.addressId))) {
                const addressId = id(item.addressId), online = flag(item.alive)
                const [a] = await db.query('SELECT a.address_id,a.notifications,a.label,a.value FROM address a JOIN network net ON net.network_id=a.network_id WHERE a.address_id=? AND net.group_id=? AND a.deleted_at IS NULL AND net.deleted_at IS NULL AND a.tracking=1 FOR UPDATE', [addressId, n.group_id])
                if (!a)
                    continue
                const [before] = await db.query('SELECT MAX(o.online) AS online FROM address_observation o JOIN node nd ON nd.node_id=o.node_id WHERE o.address_id=? AND nd.group_id=? AND nd.deleted_at IS NULL AND o.observed_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND)', [addressId, n.group_id, fresh])
                const mac = typeof item.mac === 'string' && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(item.mac) ? item.mac : null
                await db.query('INSERT INTO address_observation (address_id,node_id,online,mac,observed_at) VALUES (?,?,?,?,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE online=VALUES(online),mac=VALUES(mac),observed_at=VALUES(observed_at)', [addressId, n.node_id, online, mac])
                const [s] = await db.query('SELECT MAX(o.online) AS online,MAX(o.observed_at) AS seen FROM address_observation o JOIN node n ON n.node_id=o.node_id WHERE o.address_id=? AND n.deleted_at IS NULL AND n.group_id=? AND o.observed_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? SECOND)', [addressId, n.group_id, fresh])
                await db.query('UPDATE address SET online=?,last_report_at=?,mac=COALESCE(?,mac) WHERE address_id=?', [s.online || 0, s.seen, online ? mac : null, addressId])
                if (a.notifications && before.online !== null && Number(before.online) !== Number(s.online))
                    transitions.push({ addressId, label: a.label || a.value, online: Boolean(s.online) })
            }
            await db.query('UPDATE node SET last_report_at=UTC_TIMESTAMP() WHERE node_id=?', [n.node_id])
        })
        for (const t of transitions) {
            try {
                if (t.online)
                    await query("UPDATE alert SET resolved_at=UTC_TIMESTAMP() WHERE address_id=? AND source='address' AND resolved_at IS NULL", [t.addressId])
                else
                    await IntegrationService.alert('address', `Device offline: ${t.label}`, 'All fresh observations report offline', 'medium', n.group_id, { addressId: t.addressId, nodeId: n.node_id })
            }
            catch (e) {
                console.error('Device notification failed', e)
            }
        }
    }
}
