import { resolveDeviceStatus, deviceStatusResponse } from '../models/device.model'
import { query, camel, AppDataSource } from '../db'
import { fail, scope, flag } from '../utils'
import { NetworkService } from './network.service'
import { VariableService } from './variable.service'
import { randomUUID } from 'node:crypto'
// Only current observations from active nodes in the same group count.
export const observationJoin = `LEFT JOIN (
    SELECT o.address_id, MAX(o.online) AS observed_online, MAX(o.observed_at) AS observed_at
    FROM address_observation o
    JOIN node nd ON nd.node_id=o.node_id AND nd.deleted_at IS NULL
    JOIN address ad ON ad.address_id=o.address_id AND ad.deleted_at IS NULL
    JOIN network net ON net.network_id=ad.network_id AND net.group_id=nd.group_id AND net.deleted_at IS NULL
    WHERE o.observed_at>=DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? SECOND)
    GROUP BY o.address_id
) obs ON obs.address_id=a.address_id`
export class AddressService {
    static freshness(v: Record<string, string>) {
        return VariableService.number(v, 'node.scan.interval', 300) + VariableService.number(v, 'node.timeout', 120)
    }
    static present(row: any, status: string) {
        const data = camel(row)
        delete data.observedAt
        delete data.observedOnline
        delete data.verified
        delete data.isVerified
        for (const key of ['tracking', 'wol', 'notifications'])
            data[key] = Boolean(data[key])
        data.online = status === 'online'
        data.status = status
        return data
    }
    static async status(row: any, v?: Record<string, string>) {
        const vars = v || await VariableService.all()
        return resolveDeviceStatus(row, this.freshness(vars))
    }
    static async list(networkId: number, userId: number, search = '') {
        await NetworkService.get(networkId, userId)
        const vars = await VariableService.all()
        const rows = await query('SELECT a.*,obs.observed_at,obs.observed_online FROM address a JOIN network n ON n.network_id=a.network_id ' + observationJoin + ' WHERE a.network_id=? AND a.deleted_at IS NULL AND n.deleted_at IS NULL AND ' + scope('n') + ' AND CONCAT_WS(" ",a.value,a.label,a.device,a.mac,a.note) LIKE ? ORDER BY INET_ATON(a.value)', [this.freshness(vars), networkId, userId, `%${search}%`])
        return Promise.all(rows.map(async (r: any) => {
            const result = this.present(r, await this.status(r, vars))
            delete result.token
            return result
        }))
    }
    static async get(addressId: number, userId: number) {
        const vars = await VariableService.all()
        const [row] = await query('SELECT a.*,obs.observed_at,obs.observed_online FROM address a JOIN network n ON n.network_id=a.network_id ' + observationJoin + ' WHERE a.address_id=? AND a.deleted_at IS NULL AND n.deleted_at IS NULL AND ' + scope('n'), [this.freshness(vars), addressId, userId])
        if (!row)
            fail(404, 'NOT_FOUND')
        return this.present(row, await this.status(row, vars))
    }
    static async update(addressId: number, userId: number, body: any) {
        const old = await this.get(addressId, userId)
        const columns = ['label', 'device', 'mac', 'note', 'tracking', 'wol', 'notifications']
        const keys = columns.filter(k => Object.hasOwn(body, k))
        const values = keys.map(k => {
            if (['tracking', 'wol', 'notifications'].includes(k))
                return flag(body[k])
            if (body[k] === null)
                return null
            if (typeof body[k] !== 'string' || body[k].length > (k === 'note' ? 10000 : 255))
                fail(400, 'INVALID_TEXT')
            return body[k]
        })
        if (keys.length)
            await AppDataSource.transaction(async (db) => {
                await db.query('UPDATE address SET ' + keys.map(k => `\`${k}\`=?`).join(',') + ' WHERE address_id=?', [...values, addressId])
                if (Object.hasOwn(body, 'tracking') && Boolean(body.tracking) !== old.tracking) {
                    await db.query('DELETE FROM address_observation WHERE address_id=?', [addressId])
                    await db.query('UPDATE address SET online=0,last_report_at=NULL WHERE address_id=?', [addressId])
                }
            })
    }
    static async rotate(addressId: number, userId: number) {
        await this.get(addressId, userId)
        const token = randomUUID()
        await query('UPDATE address SET token=? WHERE address_id=?', [token, addressId])
        return { token }
    }
    static async publicStatus(token: string) {
        if (!token || token.length > 255)
            fail(404, 'NOT_FOUND')
        const vars = await VariableService.all()
        const rows = await query('SELECT a.*,obs.observed_at,obs.observed_online FROM address a JOIN network n ON n.network_id=a.network_id JOIN `group` g ON g.group_id=n.group_id ' + observationJoin + ' WHERE a.token=? AND BINARY a.token=BINARY ? AND a.deleted_at IS NULL AND n.deleted_at IS NULL AND g.deleted_at IS NULL LIMIT 2', [this.freshness(vars), token, token])
        if (rows.length !== 1)
            fail(404, 'NOT_FOUND')
        return deviceStatusResponse(rows[0], this.freshness(vars))
    }
}
