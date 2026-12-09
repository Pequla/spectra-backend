import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceStatusResponse, resolveDeviceStatus } from '../src/models/device.model.ts'
const now = Date.parse('2026-12-09T12:00:00Z')
const observedAt = new Date(now - 30000).toISOString()
const base = { tracking: 1, observed_online: 1, observed_at: observedAt, last_report_at: observedAt }
test('fresh positive observation reports online', () => {
    assert.equal(resolveDeviceStatus(base, 420, now), 'online')
})
test('fresh negative observation reports offline', () => {
    assert.equal(resolveDeviceStatus({ ...base, observed_online: 0 }, 420, now), 'offline')
})
test('expired, absent, invalid and future observations report unknown', () => {
    assert.equal(resolveDeviceStatus(base, 10, now), 'unknown')
    assert.equal(resolveDeviceStatus({ ...base, observed_at: null }, 420, now), 'unknown')
    assert.equal(resolveDeviceStatus({ ...base, observed_at: 'invalid' }, 420, now), 'unknown')
    assert.equal(resolveDeviceStatus({ ...base, observed_at: new Date(now + 1000) }, 420, now), 'unknown')
    assert.equal(resolveDeviceStatus({ ...base, observed_online: null }, 420, now), 'unknown')
})
test('disabled tracking never exposes a positive state', () => {
    assert.equal(resolveDeviceStatus({ ...base, tracking: 0 }, 420, now), 'unknown')
})
test('public response contains no private fields and preserves nullable online', () => {
    const device = { ...base, token: 'private', value: '192.0.2.1', mac: 'private', group_id: 42 }
    assert.deepEqual(deviceStatusResponse(device, 10, now), {
        status: 'unknown', online: null, tracking: true,
        lastReportAt: observedAt, checkedAt: new Date(now).toISOString()
    })
})
