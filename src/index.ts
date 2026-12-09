import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { AppDataSource } from './db'
import { ApiRoute } from './routes/api.route'
import { HttpError } from './utils'
import { TerminalService } from './services/terminal.service'
import { WorkerService } from './services/worker.service'
for (const key of ['ACCESS_TOKEN_SECRET', 'REFRESH_TOKEN_SECRET', 'DATABASE_USERNAME', 'DATABASE_PASSWORD']) {
    if (!process.env[key])
        throw Error(`Missing ${key}`)
}
if (process.env.ACCESS_TOKEN_SECRET!.length < 32 || process.env.REFRESH_TOKEN_SECRET!.length < 32 || process.env.ACCESS_TOKEN_SECRET === process.env.REFRESH_TOKEN_SECRET)
    throw Error('Use distinct JWT secrets of at least 32 characters')
const app = express()
app.disable('x-powered-by')
const proxyHops = Number(process.env.TRUST_PROXY_HOPS || 0)
if (Number.isInteger(proxyHops) && proxyHops > 0)
    app.set('trust proxy', proxyHops)
const limits = new Map<string, {
    count: number
    expires: number
}>()
app.use((req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/+$/, '')
    const limit = path === '/api/user/login' ? 15 : path === '/api/public/device/status' ? 180 : 0
    if (!limit)
        return next()
    const key = `${req.ip || req.socket.remoteAddress}:${path}`
    const now = Date.now()
    let entry = limits.get(key)
    if (!entry || entry.expires <= now) {
        if (limits.size >= 50000) {
            res.status(429).json({ message: 'RATE_LIMITED' })
            return
        }
        entry = { count: 0, expires: now + 60000 }
        limits.set(key, entry)
    }
    entry.count++
    if (entry.count > limit) {
        res.set('Retry-After', String(Math.ceil((entry.expires - now) / 1000)))
        res.status(429).json({ message: 'RATE_LIMITED' })
        return
    }
    next()
})
setInterval(() => {
    for (const [key, entry] of limits)
        if (entry.expires <= Date.now())
            limits.delete(key)
}, 60000).unref()
app.use(cors({ origin: process.env.FRONTEND_ORIGIN || false }))
app.use(express.json({ limit: '4mb' }))
app.use('/api', ApiRoute)
app.use((_req, res) => res.status(404).json({ message: 'NOT_FOUND' }))
app.use((err: any, _req: any, res: any, _next: any) => {
    if (err instanceof HttpError)
        res.status(err.status).json({ message: err.message })
    else if (err.status === 400 || err.status === 413)
        res.status(err.status).json({ message: 'INVALID_REQUEST' })
    else {
        console.error(err)
        res.status(500).json({ message: 'INTERNAL_ERROR' })
    }
})
await AppDataSource.initialize()
const server = app.listen(Number(process.env.SERVER_PORT || 5100), '0.0.0.0', () => console.log('Spectra backend ready'))
TerminalService.attach(server)
WorkerService.start()
