export type DeviceStatus = 'online' | 'offline' | 'unknown'
export interface DeviceObservation {
    tracking: boolean | number
    observed_online: boolean | number | null
    observed_at: Date | string | null
    last_report_at: Date | string | null
}
export function resolveDeviceStatus(row: DeviceObservation, freshnessSeconds: number, now = Date.now()): DeviceStatus {
    if (!row.tracking || !row.observed_at)
        return 'unknown'
    const age = now - new Date(row.observed_at).getTime()
    if (!Number.isFinite(age) || age < 0 || age > freshnessSeconds * 1000 || row.observed_online === null)
        return 'unknown'
    return row.observed_online ? 'online' : 'offline'
}
export function deviceStatusResponse(row: DeviceObservation, freshnessSeconds: number, now = Date.now()) {
    const status = resolveDeviceStatus(row, freshnessSeconds, now)
    return {
        status,
        online: status === 'unknown' ? null : status === 'online',
        tracking: Boolean(row.tracking),
        lastReportAt: row.observed_at || row.last_report_at,
        checkedAt: new Date(now).toISOString()
    }
}
