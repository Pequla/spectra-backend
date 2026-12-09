import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import { query } from '../db'
import { fail, passwordVersion, verifyUser } from '../utils'
export class UserService {
    static tokens(user: any) {
        const claims = { id: user.user_id, pv: passwordVersion(user.password) }
        return {
            access: jwt.sign({ ...claims, kind: 'access' }, process.env.ACCESS_TOKEN_SECRET!, { expiresIn: Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 900) }),
            refresh: jwt.sign({ ...claims, kind: 'refresh' }, process.env.REFRESH_TOKEN_SECRET!, { expiresIn: Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 604800) }),
            name: user.display_name
        }
    }
    static async login(body: any) {
        if (typeof body.username !== 'string' || typeof body.password !== 'string')
            fail(401, 'LOGIN_FAILED')
        const [user] = await query('SELECT * FROM `user` WHERE (username=? OR email=?) AND active=1 AND deleted_at IS NULL LIMIT 1', [body.username, body.username])
        if (!user || !await bcrypt.compare(body.password, user.password))
            fail(401, 'LOGIN_FAILED')
        await query('UPDATE `user` SET last_login_at=UTC_TIMESTAMP() WHERE user_id=?', [user.user_id])
        return this.tokens(user)
    }
    static async refresh(token: string) {
        return this.tokens(await verifyUser(token, true))
    }
    static async changePassword(userId: number, body: any) {
        const [user] = await query('SELECT password FROM `user` WHERE user_id=?', [userId])
        if (typeof body.currentPassword !== 'string' || !await bcrypt.compare(body.currentPassword, user.password))
            fail(400, 'WRONG_PASSWORD')
        if (typeof body.password !== 'string' || body.password.length < 12 || Buffer.byteLength(body.password) > 72)
            fail(400, 'PASSWORD_LENGTH_12_TO_72_BYTES')
        await query('UPDATE `user` SET password=? WHERE user_id=?', [await bcrypt.hash(body.password, 12), userId])
    }
}
