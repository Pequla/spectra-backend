import { createHmac, timingSafeEqual } from 'node:crypto'

export function verifyMilestoneSignature(token: string, signature: string, rawBody: Buffer): boolean {
    if (!token || !signature || !Buffer.isBuffer(rawBody))
        return false
    const digest = createHmac('sha256', token).update(rawBody).digest('base64')
    const expected = Buffer.from(`sha256=${digest}`)
    const received = Buffer.from(signature)
    return expected.length === received.length && timingSafeEqual(expected, received)
}

const cameraKind = '5135ba21-f1dc-4321-806a-6ce2017343c0'

export function normalizeMilestoneEvent(body: any) {
    const header = body.Event?.EventHeader
    if (!header || typeof header !== 'object')
        return body
    const source = header.Source
    const fqid = source?.FQID
    const isCamera = String(fqid?.Kind || '').toLowerCase() === cameraKind && Number(fqid?.FolderType ?? 0) === 0
    const eventType = header.Name || header.Type
    const eventName = String(eventType || '').trim().toLowerCase()
    // Only explicit connectivity events change the last known state.
    const online = ['communication restored', 'camera communication restored', 'camera connected', 'device communication restored']
    const offline = ['communication lost', 'camera communication lost', 'camera disconnected', 'device communication lost', 'connection lost']
    return {
        eventId: header.ID,
        eventType,
        occurredAt: header.Timestamp,
        cameraId: isCamera ? fqid.ObjectId : null,
        cameraName: isCamera ? source.Name : null,
        status: isCamera && online.includes(eventName) ? 'online' : isCamera && offline.includes(eventName) ? 'offline' : 'unknown'
    }
}
