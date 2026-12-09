import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { normalizeMilestoneEvent, verifyMilestoneSignature } from '../src/models/milestone.model.ts'

const token = 'test-secret'
const raw = Buffer.from('{ "Event": {} }')
const signature = 'sha256=' + createHmac('sha256', token).update(raw).digest('base64')

test('signature is checked against original bytes', () => {
    assert.equal(verifyMilestoneSignature(token, signature, raw), true)
    assert.equal(verifyMilestoneSignature(token, signature, Buffer.from('{"Event":{}}')), false)
    assert.equal(verifyMilestoneSignature('wrong', signature, raw), false)
    assert.equal(verifyMilestoneSignature(token, '', raw), false)
})

test('native camera event is normalized', () => {
    const header = { ID: 'event-1', Name: 'Communication lost', Timestamp: '2026-12-09T13:00:00Z', Source: { Name: 'Camera 1', FQID: { ObjectId: 'camera-1', Kind: '5135BA21-F1DC-4321-806A-6CE2017343C0', FolderType: 0 } } }
    const event = normalizeMilestoneEvent({ Event: { EventHeader: header } })
    assert.equal(event.eventId, 'event-1')
    assert.equal(event.cameraId, 'camera-1')
    assert.equal(event.status, 'offline')
    header.Name = 'Communication restored'
    assert.equal(normalizeMilestoneEvent({ Event: { EventHeader: header } }).status, 'online')
    header.Name = 'Motion detected'
    assert.equal(normalizeMilestoneEvent({ Event: { EventHeader: header } }).status, 'unknown')
    header.Source.FQID.Kind = 'different-kind'
    assert.equal(normalizeMilestoneEvent({ Event: { EventHeader: header } }).cameraId, null)
})
