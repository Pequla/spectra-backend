import type { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { query } from './db'
export class HttpError extends Error {
    constructor(public status: number, message: string) {
        super(message)
    }
}
export function fail(status: number, message: string): never {
    throw new HttpError(status, message)
}
export function route(fn: (req: any, res: Response) => Promise<any>) {
    return (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next)
}
export function bearer(req: Request) {
    return req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] || ''
}
export async function verifyUser(token: string, refresh = false) {
    let claims: any
    try {
        claims = jwt.verify(token, process.env[refresh ? 'REFRESH_TOKEN_SECRET' : 'ACCESS_TOKEN_SECRET']!, { algorithms: ['HS256'] })
    }
    catch {
        fail(401, 'INVALID_TOKEN')
    }
    if (claims.kind !== (refresh ? 'refresh' : 'access'))
        fail(401, 'INVALID_TOKEN')
    const [user] = await query('SELECT user_id, display_name, password FROM `user` WHERE user_id=? AND active=1 AND deleted_at IS NULL', [claims.id])
    if (!user || claims.pv !== passwordVersion(user.password))
        fail(401, 'INVALID_TOKEN')
    return user
}
import { createHash } from 'node:crypto'
export const passwordVersion = (hash: string) => createHash('sha256').update(hash).digest('hex')
export function authenticateToken(req: any, res: Response, next: NextFunction) {
    verifyUser(bearer(req)).then(user => {
        req.user = { id: user.user_id }
        next()
    }).catch(next)
}
export function id(value: any) {
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < 1)
        fail(400, 'INVALID_ID')
    return n
}
export function text(value: any, max = 255) {
    if (typeof value !== 'string' || !value.trim() || value.length > max)
        fail(400, 'INVALID_TEXT')
    return value.trim()
}
export function flag(value: any) {
    if (![true, false, 0, 1].includes(value))
        fail(400, 'INVALID_BOOLEAN')
    return Number(value)
}
export const scope = (alias: string) => `EXISTS (SELECT 1 FROM user_group ug JOIN \`group\` allowed_group ON allowed_group.group_id=ug.group_id WHERE ug.user_id=? AND ug.deleted_at IS NULL AND allowed_group.deleted_at IS NULL AND ug.group_id=${alias}.group_id)`
export async function requireGroup(groupId: number, userId: number) {
    const [row] = await query('SELECT g.group_id FROM `group` g WHERE g.group_id=? AND g.deleted_at IS NULL AND ' + scope('g'), [groupId, userId])
    if (!row)
        fail(404, 'NOT_FOUND')
}
