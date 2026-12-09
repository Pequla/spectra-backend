import { randomUUID } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { AppDataSource, query, camel } from '../db'
import { fail, id, requireGroup, scope, text } from '../utils'
function addresses(range: string) {
    const [ip, bits, extra] = range.split('/')
    const prefix = Number(bits)
    if (extra !== undefined || !isIPv4(ip) || !/^\d+$/.test(bits || '') || prefix < 20 || prefix > 30)
        fail(400, 'IPV4_CIDR_20_TO_30_REQUIRED')
    const n = ip.split('.').reduce((a, b) => a * 256 + Number(b), 0)
    const size = 2 ** (32 - prefix)
    if (n % size !== 0)
        fail(400, 'CIDR_MUST_BE_NETWORK_ADDRESS')
    return Array.from({ length: size - 2 }, (_, i) => [24, 16, 8, 0].map(b => ((n + i + 1) >>> b) & 255).join('.'))
}
export class NetworkService {
    static async list(userId: number, search = '') {
        return (await query('SELECT n.*, g.name AS group_name FROM network n JOIN `group` g ON g.group_id=n.group_id WHERE n.deleted_at IS NULL AND ' + scope('n') + ' AND CONCAT_WS(" ",n.name,n.`range`,g.name) LIKE ? ORDER BY g.name,n.name', [userId, `%${search}%`])).map(camel)
    }
    static async get(id: number, userId: number) {
        const [row] = await query('SELECT n.*,g.name AS group_name FROM network n JOIN `group` g ON g.group_id=n.group_id WHERE n.network_id=? AND n.deleted_at IS NULL AND ' + scope('n'), [id, userId])
        if (!row)
            fail(404, 'NOT_FOUND')
        return camel(row)
    }
    static async create(body: any, userId: number) {
        const groupId = id(body.groupId), name = text(body.name), range = text(body.range), ips = addresses(range)
        await requireGroup(groupId, userId)
        return AppDataSource.transaction(async (db) => {
            await db.query('SELECT group_id FROM `group` WHERE group_id=? FOR UPDATE', [groupId])
            const [existing] = await db.query('SELECT network_id FROM network WHERE group_id=? AND `range`=? AND deleted_at IS NULL', [groupId, range])
            if (existing)
                fail(409, 'NETWORK_EXISTS')
            const result = await db.query('INSERT INTO network (group_id,name,`range`) VALUES (?,?,?)', [groupId, name, range])
            for (let i = 0; i < ips.length; i += 250) {
                const batch = ips.slice(i, i + 250)
                await db.query('INSERT INTO address (network_id,value,token) VALUES ' + batch.map(() => '(?,?,?)').join(','), batch.flatMap(ip => [result.insertId, ip, randomUUID()]))
            }
            return { networkId: result.insertId }
        })
    }
    static async update(networkId: number, body: any, userId: number) {
        const old = await this.get(networkId, userId)
        if ((body.range !== undefined && body.range !== old.range) || (body.groupId !== undefined && Number(body.groupId) !== old.groupId))
            fail(400, 'NETWORK_RANGE_AND_GROUP_IMMUTABLE')
        await query('UPDATE network SET name=? WHERE network_id=?', [text(body.name), networkId])
    }
    static async delete(networkId: number, userId: number) {
        await this.get(networkId, userId)
        await query('UPDATE network SET deleted_at=UTC_TIMESTAMP() WHERE network_id=?', [networkId])
    }
}
