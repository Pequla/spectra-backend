import { query } from '../db'
export class VariableService {
    static async all(): Promise<Record<string, string>> {
        return Object.fromEntries((await query('SELECT `key`, value FROM variable')).map((r: any) => [r.key, r.value]))
    }
    static number(v: Record<string, string>, key: string, fallback: number, min = 1, max = 86400 * 365) {
        const n = Number(v[key])
        return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback
    }
}
