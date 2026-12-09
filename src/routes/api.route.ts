import { Router } from 'express'
import { query, camel } from '../db'
import { route, authenticateToken, bearer, id, scope } from '../utils'
import { UserService } from '../services/user.service'
import { NetworkService } from '../services/network.service'
import { AddressService, observationJoin } from '../services/address.service'
import { NodeService } from '../services/node.service'
import { VariableService } from '../services/variable.service'
import { IntegrationService } from '../services/integration.service'
import { TerminalService } from '../services/terminal.service'
export const ApiRoute = Router()
ApiRoute.post('/user/login', route(async (req, res) => res.json(await UserService.login(req.body))))
ApiRoute.post('/user/refresh', route(async (req, res) => res.json(await UserService.refresh(bearer(req)))))
ApiRoute.get('/public/device/status', route(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    res.json(await AddressService.publicStatus(req.get('x-token') || ''))
}))
ApiRoute.get('/node/heartbeat', route(async (req, res) => res.json(await NodeService.heartbeat(req.get('x-token') || '', req.ip || ''))))
ApiRoute.post('/node/heartbeat', route(async (req, res) => {
    await NodeService.report(req.get('x-token') || '', req.body)
    res.sendStatus(204)
}))
ApiRoute.post('/node/traffic', route(async (req, res) => res.json(await IntegrationService.traffic(req.get('x-token') || '', req.body))))
ApiRoute.post('/cctv/webhook', route(async (req, res) => res.json(await IntegrationService.cctv(req.get('x-hub-signature-256') || '', req.body, (req as any).rawBody))))
ApiRoute.use(authenticateToken)
ApiRoute.put('/user/password', route(async (req, res) => {
    await UserService.changePassword(req.user.id, req.body)
    res.sendStatus(204)
}))
ApiRoute.get('/group', route(async (req, res) => res.json((await query('SELECT g.group_id,g.name FROM `group` g WHERE g.deleted_at IS NULL AND ' + scope('g') + ' ORDER BY g.name', [req.user.id])).map(camel))))
ApiRoute.get('/network', route(async (req, res) => res.json(await NetworkService.list(req.user.id, String(req.query.search || '')))))
ApiRoute.post('/network', route(async (req, res) => res.status(201).json(await NetworkService.create(req.body, req.user.id))))
ApiRoute.get('/network/:id', route(async (req, res) => res.json(await NetworkService.get(id(req.params.id), req.user.id))))
ApiRoute.put('/network/:id', route(async (req, res) => {
    await NetworkService.update(id(req.params.id), req.body, req.user.id)
    res.sendStatus(204)
}))
ApiRoute.delete('/network/:id', route(async (req, res) => {
    await NetworkService.delete(id(req.params.id), req.user.id)
    res.sendStatus(204)
}))
ApiRoute.get('/network/:id/address', route(async (req, res) => res.json(await AddressService.list(id(req.params.id), req.user.id, String(req.query.search || '')))))
ApiRoute.get('/address/:id', route(async (req, res) => res.json(await AddressService.get(id(req.params.id), req.user.id))))
ApiRoute.put('/address/:id', route(async (req, res) => {
    await AddressService.update(id(req.params.id), req.user.id, req.body)
    res.sendStatus(204)
}))
ApiRoute.post('/address/:id/token', route(async (req, res) => res.json(await AddressService.rotate(id(req.params.id), req.user.id))))
ApiRoute.get('/node', route(async (req, res) => res.json(await NodeService.list(req.user.id, String(req.query.search || '')))))
ApiRoute.post('/node', route(async (req, res) => res.status(201).json(await NodeService.create(req.body, req.user.id))))
ApiRoute.get('/node/:id', route(async (req, res) => res.json(await NodeService.get(id(req.params.id), req.user.id))))
ApiRoute.put('/node/:id', route(async (req, res) => {
    await NodeService.update(id(req.params.id), req.user.id, req.body)
    res.sendStatus(204)
}))
ApiRoute.delete('/node/:id', route(async (req, res) => {
    await NodeService.delete(id(req.params.id), req.user.id)
    res.sendStatus(204)
}))
ApiRoute.post('/node/:id/terminal', route(async (req, res) => res.json(await TerminalService.ticket(id(req.params.id), req.user.id))))
ApiRoute.get('/cctv', route(async (req, res) => res.json({ cameras: (await query('SELECT * FROM cctv_camera ORDER BY name')).map(camel), events: (await query('SELECT e.*,c.name AS camera_name FROM cctv_event e LEFT JOIN cctv_camera c ON c.cctv_camera_id=e.cctv_camera_id ORDER BY e.created_at DESC LIMIT 100')).map(camel) })))
ApiRoute.get('/alert', route(async (req, res) => res.json((await query('SELECT a.* FROM alert a WHERE (a.group_id IS NULL AND a.source=\'cctv\') OR ' + scope('a') + ' ORDER BY a.created_at DESC LIMIT 200', [req.user.id])).map(camel))))
ApiRoute.get('/traffic', route(async (req, res) => res.json((await query('SELECT a.traffic_analysis_id,a.group_id,a.node_id,a.status,a.severity,a.summary,a.statistics,a.model,a.model_version,a.method,a.error,a.created_at,g.name AS group_name,n.name AS node_name FROM traffic_analysis a LEFT JOIN `group` g ON g.group_id=a.group_id LEFT JOIN node n ON n.node_id=a.node_id WHERE ' + scope('a') + ' ORDER BY a.created_at DESC LIMIT 200', [req.user.id])).map(camel))))
ApiRoute.get('/dashboard', route(async (req, res) => {
    const v = await VariableService.all(), fresh = VariableService.number(v, 'node.scan.interval', 300) + VariableService.number(v, 'node.timeout', 120)
    const [devices] = await query('SELECT COUNT(*) AS count FROM address a JOIN network n ON n.network_id=a.network_id ' + observationJoin + ' WHERE a.deleted_at IS NULL AND n.deleted_at IS NULL AND a.tracking=1 AND obs.observed_online=1 AND ' + scope('n'), [fresh, req.user.id])
    const nodes = await NodeService.list(req.user.id)
    const [alerts] = await query('SELECT COUNT(*) AS count FROM alert a WHERE a.resolved_at IS NULL AND ((a.group_id IS NULL AND a.source=\'cctv\') OR ' + scope('a') + ')', [req.user.id])
    const cameras = await query('SELECT status,COUNT(*) AS count FROM cctv_camera GROUP BY status')
    res.json({ activeDevices: Number(devices.count), onlineNodes: nodes.filter((n: any) => n.online).length, totalNodes: nodes.length, alerts: Number(alerts.count), cameras })
}))
