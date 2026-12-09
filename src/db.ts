import 'dotenv/config'
import { DataSource } from 'typeorm'
import { readFileSync } from 'node:fs'
export const AppDataSource = new DataSource({
    type: 'mysql',
    host: process.env.DATABASE_HOST,
    port: Number(process.env.DATABASE_PORT || 3306),
    username: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD,
    database: process.env.DATABASE_NAME || 'spectra_v2',
    timezone: 'Z',
    synchronize: false,
    ssl: process.env.DATABASE_CA_FILE ? { ca: readFileSync(process.env.DATABASE_CA_FILE, 'utf8'), rejectUnauthorized: true } : undefined,
    extra: process.env.DATABASE_SOCKET_PATH ? { socketPath: process.env.DATABASE_SOCKET_PATH } : {},
    entities: []
})
export const query = (sql: string, args: any[] = []) => AppDataSource.query(sql, args)
export function camel(row: any): any {
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), value]))
}
