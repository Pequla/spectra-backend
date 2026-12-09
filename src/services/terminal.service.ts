import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { query } from '../db'
import { fail, verifyUser } from '../utils'
import { NodeService } from './node.service'
import { VariableService } from './variable.service'
type Ticket = {
    nodeId: number
    userId: number
    groupId: number
    expires: number
}
type Session = {
    id: string
    nodeId: number
    userId: number
    browser: WebSocket
    node: WebSocket
    last: number
}
const tickets = new Map<string, Ticket>()
const nodes = new Map<number, WebSocket>()
const sessions = new Map<string, Session>()
function send(ws: WebSocket, data: any) {
    if (ws.readyState !== WebSocket.OPEN)
        return
    if (ws.bufferedAmount > 2 * 1024 * 1024) {
        ws.close(1009, 'Output buffer limit')
        return
    }
    ws.send(JSON.stringify(data))
}
async function closeSession(s: Session, reason: string) {
    if (!sessions.delete(s.id))
        return
    send(s.node, { type: 'close', sessionId: s.id })
    send(s.browser, { type: 'closed', reason })
    s.browser.close()
    await query('UPDATE terminal_session SET status=\'closed\',closed_at=UTC_TIMESTAMP(),close_reason=? WHERE session_uuid=?', [reason, s.id])
}
export class TerminalService {
    static async ticket(nodeId: number, userId: number) {
        const n = await NodeService.get(nodeId, userId)
        if (!nodes.has(nodeId))
            fail(409, 'NODE_NOT_CONNECTED')
        if ([...tickets.values()].filter(t => t.userId === userId && t.expires > Date.now()).length >= 5)
            fail(429, 'TOO_MANY_TERMINAL_TICKETS')
        const ticket = randomUUID()
        tickets.set(ticket, { nodeId, userId, groupId: n.groupId, expires: Date.now() + 30000 })
        return { ticket, expiresIn: 30 }
    }
    static attach(server: Server) {
        void query("UPDATE terminal_session SET status='closed',closed_at=UTC_TIMESTAMP(),close_reason='Backend restarted' WHERE status IN ('connecting','active')").catch(console.error)
        const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 })
        const alive = new WeakMap<WebSocket, boolean>()
        server.on('upgrade', (req, socket, head) => {
            const path = new URL(req.url || '/', 'http://localhost').pathname
            if (path !== '/ws/node' && path !== '/ws/terminal') {
                socket.destroy()
                return
            }
            if (path === '/ws/terminal' && process.env.FRONTEND_ORIGIN && req.headers.origin !== process.env.FRONTEND_ORIGIN) {
                socket.destroy()
                return
            }
            wss.handleUpgrade(req, socket, head, ws => {
                alive.set(ws, true)
                ws.on('pong', () => alive.set(ws, true))
                ws.on('error', () => ws.close())
                const timer = setTimeout(() => ws.close(1008, 'Authentication timeout'), 5000)
                ws.once('message', async (raw) => {
                    clearTimeout(timer)
                    try {
                        const auth = JSON.parse(raw.toString())
                        if (ws.readyState !== WebSocket.OPEN)
                            return
                        if (path === '/ws/node') {
                            const n = await NodeService.byToken(String(auth.token || ''))
                            if (ws.readyState !== WebSocket.OPEN)
                                return
                            nodes.get(n.node_id)?.close()
                            nodes.set(n.node_id, ws)
                            ws.on('message', raw => {
                                try {
                                    const m = JSON.parse(raw.toString()), s = sessions.get(m.sessionId)
                                    if (!s || s.node !== ws)
                                        return
                                    if (m.type === 'output' && typeof m.data === 'string')
                                        send(s.browser, { type: 'output', data: m.data })
                                    if (m.type === 'ready')
                                        send(s.browser, { type: 'ready' })
                                    if (m.type === 'exit')
                                        void closeSession(s, 'Node shell exited').catch(console.error)
                                }
                                catch {
                                    ws.close(1008)
                                }
                            })
                            ws.on('close', () => {
                                if (nodes.get(n.node_id) === ws)
                                    nodes.delete(n.node_id)
                                for (const s of sessions.values())
                                    if (s.node === ws)
                                        void closeSession(s, 'Node disconnected').catch(console.error)
                            })
                            send(ws, { type: 'authenticated' })
                        }
                        else {
                            const t = tickets.get(auth.ticket)
                            tickets.delete(auth.ticket)
                            if (!t || t.expires < Date.now()) {
                                ws.close(1008)
                                return
                            }
                            const user = await verifyUser(String(auth.access || ''))
                            if (user.user_id !== t.userId) {
                                ws.close(1008)
                                return
                            }
                            await NodeService.get(t.nodeId, t.userId)
                            const node = nodes.get(t.nodeId)
                            if (!node) {
                                ws.close(1013)
                                return
                            }
                            if (ws.readyState !== WebSocket.OPEN)
                                return
                            if ([...sessions.values()].filter(s => s.userId === t.userId).length >= 3 || [...sessions.values()].filter(s => s.nodeId === t.nodeId).length >= 5) {
                                ws.close(1008, 'Too many sessions')
                                return
                            }
                            const s: Session = { id: randomUUID(), nodeId: t.nodeId, userId: t.userId, node, browser: ws, last: Date.now() }
                            await query('INSERT INTO terminal_session (session_uuid,user_id,node_id,group_id,status,connected_at) VALUES (?,?,?,?,\'active\',UTC_TIMESTAMP())', [s.id, t.userId, t.nodeId, t.groupId])
                            sessions.set(s.id, s)
                            if (ws.readyState !== WebSocket.OPEN || node.readyState !== WebSocket.OPEN) {
                                await closeSession(s, 'Connection closed during setup')
                                return
                            }
                            ws.on('close', () => void closeSession(s, 'Browser disconnected').catch(console.error))
                            ws.on('message', raw => {
                                try {
                                    const m = JSON.parse(raw.toString())
                                    if (m.type === 'input' && typeof m.data === 'string' && m.data.length <= 16384) {
                                        s.last = Date.now()
                                        send(node, { type: 'input', sessionId: s.id, data: m.data })
                                    }
                                    if (m.type === 'resize' && Number.isInteger(m.cols) && Number.isInteger(m.rows) && m.cols >= 2 && m.cols <= 500 && m.rows >= 2 && m.rows <= 300)
                                        send(node, { type: 'resize', sessionId: s.id, cols: m.cols, rows: m.rows })
                                }
                                catch {
                                    ws.close(1008)
                                }
                            })
                            send(node, { type: 'open', sessionId: s.id, cols: 80, rows: 24 })
                        }
                    }
                    catch {
                        ws.close(1008, 'Unauthorized')
                    }
                })
            })
        })
        setInterval(async () => {
            try {
                for (const [key, t] of tickets)
                    if (t.expires < Date.now())
                        tickets.delete(key)
                const v = await VariableService.all(), idle = VariableService.number(v, 'terminal.idle.timeout', 900) * 1000
                for (const s of sessions.values()) {
                    const [u] = await query('SELECT user_id FROM `user` WHERE user_id=? AND active=1 AND deleted_at IS NULL', [s.userId])
                    try {
                        if (!u || Date.now() - s.last > idle)
                            throw Error()
                        await NodeService.get(s.nodeId, s.userId)
                    }
                    catch {
                        await closeSession(s, 'Session expired or access revoked')
                    }
                }
                for (const [nodeId, ws] of nodes) {
                    const [n] = await query('SELECT n.node_id FROM node n JOIN `group` g ON g.group_id=n.group_id WHERE n.node_id=? AND n.deleted_at IS NULL AND g.deleted_at IS NULL', [nodeId])
                    if (!n)
                        ws.close(1008)
                    else if (alive.get(ws) === false)
                        ws.terminate()
                    else {
                        alive.set(ws, false)
                        ws.ping()
                    }
                }
            }
            catch (e) {
                console.error(e)
            }
        }, 15000).unref()
    }
}
