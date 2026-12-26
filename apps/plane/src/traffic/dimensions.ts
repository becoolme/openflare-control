/**
 * Range totals and top-N dimensions (visitors, hosts, paths, countries) for
 * traffic analytics. Split from `store.ts`, which owns ingest, rollup,
 * pruning and the series/aggregate entry point `queryTraffic`.
 */
import type { Pool, PoolClient } from 'pg'
import type { Granularity, TrafficHostRow } from './store.js'

export const num = (value: unknown): number => {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value !== '') return Number(value)
  if (typeof value === 'bigint') return Number(value)
  return 0
}

export const bool = (value: unknown): boolean => value === true || value === 't'

/** Minute and hour ranges read the minute buckets over the same aligned
 * interval as the series. A completed day still has its rollup row while
 * those minutes are retained; using the rollup instead would drop a partial
 * day or widen a midnight-crossing window to a whole day. Day ranges pin each
 * complete UTC day to one source: completed rollups, otherwise recent minutes. */
export async function queryVisitors(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  granularity: Granularity
): Promise<number> {
  if (granularity !== 'day') {
    const { rows } = await client.query(
      `select count(distinct v.visitor_hash) as visitors
         from plane_traffic_visitor_minute v
        where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3`,
      [hosts, new Date(from), new Date(to)]
    )
    const row = (rows[0] ?? {}) as { visitors?: unknown }
    return num(row.visitors)
  }
  const { rows } = await client.query(
    `select
       (select count(distinct v.visitor_hash)
          from plane_traffic_visitor_minute v
          join plane_traffic_minute m
            on m.cell_id = v.cell_id and m.hostname = v.hostname and m.bucket = v.bucket
         where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
           and not exists (
             select 1 from plane_traffic_day d
              where d.cell_id = m.cell_id and d.hostname = m.hostname
                and d.day = (m.bucket at time zone 'UTC')::date
                and d.day < (now() at time zone 'UTC')::date
           )) as recent,
       (select coalesce(sum(visitors), 0) from plane_traffic_day d
         where d.hostname = any($1::text[])
           and d.day >= ($2::timestamptz at time zone 'UTC')::date
           and d.day < ($3::timestamptz at time zone 'UTC')::date
           and d.day < (now() at time zone 'UTC')::date) as rolled`,
    [hosts, new Date(from), new Date(to)]
  )
  const row = (rows[0] ?? {}) as { recent?: unknown; rolled?: unknown }
  return num(row.recent) + num(row.rolled)
}

export async function queryHosts(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  granularity: Granularity
): Promise<TrafficHostRow[]> {
  const { rows } =
    granularity !== 'day'
      ? await client.query(
          `with minute_totals as (
             select m.hostname, sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
                    sum(m.bytes_out) as bytes_out, bool_or(m.approximate) as approximate
               from plane_traffic_minute m
              where m.hostname = any($1::text[]) and m.bucket >= $2 and m.bucket < $3
              group by m.hostname
           ), minute_visitors as (
             select v.hostname, count(distinct v.visitor_hash) as visitors
               from plane_traffic_visitor_minute v
              where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
              group by v.hostname
           )
           select m.hostname, m.requests, m.bytes_in, m.bytes_out,
                  coalesce(v.visitors, 0) as visitors, m.approximate
             from minute_totals m left join minute_visitors v using (hostname)
            order by m.requests desc, m.hostname`,
          [hosts, new Date(from), new Date(to)]
        )
      : await client.query(
          `with minute_totals as (
             select m.hostname, sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
                    sum(m.bytes_out) as bytes_out, bool_or(m.approximate) as approximate
               from plane_traffic_minute m
              where m.hostname = any($1::text[]) and m.bucket >= $2 and m.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by m.hostname
           ), minute_visitors as (
             select m.hostname, count(distinct v.visitor_hash) as visitors
               from plane_traffic_visitor_minute v
               join plane_traffic_minute m
                 on m.cell_id = v.cell_id and m.hostname = v.hostname and m.bucket = v.bucket
              where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by m.hostname
           ), recent as (
             select minute_totals.hostname, minute_totals.requests, minute_totals.bytes_in,
                    minute_totals.bytes_out, coalesce(minute_visitors.visitors, 0) as visitors,
                    minute_totals.approximate
               from minute_totals left join minute_visitors using (hostname)
           ), rolled as (
             select d.hostname, sum(d.requests) as requests, sum(d.bytes_in) as bytes_in,
                    sum(d.bytes_out) as bytes_out, sum(d.visitors) as visitors,
                    bool_or(d.approximate) as approximate
               from plane_traffic_day d
              where d.hostname = any($1::text[])
                and d.day >= ($2::timestamptz at time zone 'UTC')::date
                and d.day < ($3::timestamptz at time zone 'UTC')::date
                and d.day < (now() at time zone 'UTC')::date
              group by d.hostname
           )
           select hostname, sum(requests) as requests, sum(bytes_in) as bytes_in,
                  sum(bytes_out) as bytes_out, sum(visitors) as visitors,
                  bool_or(approximate) as approximate
             from (select * from recent union all select * from rolled) allrows
            group by hostname
            order by requests desc, hostname`,
          [hosts, new Date(from), new Date(to)]
        )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    hostname: String(row.hostname),
    requests: num(row.requests),
    bytesIn: num(row.bytes_in),
    bytesOut: num(row.bytes_out),
    visitors: num(row.visitors),
    approximate: bool(row.approximate),
  }))
}

export async function queryPaths(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  top: number,
  granularity: Granularity
): Promise<Array<{ path: string; requests: number; bytesOut: number }>> {
  const { rows } =
    granularity !== 'day'
      ? await client.query(
          `select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
             from plane_traffic_path_minute p
            where p.hostname = any($1::text[]) and p.bucket >= $2 and p.bucket < $3
            group by p.path
            order by requests desc, p.path
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
      : await client.query(
          `with recent as (
             select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
               from plane_traffic_path_minute p
               join plane_traffic_minute m
                 on m.cell_id = p.cell_id and m.hostname = p.hostname and m.bucket = p.bucket
              where p.hostname = any($1::text[]) and p.bucket >= $2 and p.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by p.path
           ), rolled as (
             select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
               from plane_traffic_path_day p
              where p.hostname = any($1::text[])
                and p.day >= ($2::timestamptz at time zone 'UTC')::date
                and p.day < ($3::timestamptz at time zone 'UTC')::date
                and p.day < (now() at time zone 'UTC')::date
              group by p.path
           )
           select path, sum(requests) as requests, sum(bytes_out) as bytes_out
             from (select * from recent union all select * from rolled) allrows
            group by path
            order by requests desc, path
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    path: String(row.path),
    requests: num(row.requests),
    bytesOut: num(row.bytes_out),
  }))
}

export async function queryCountries(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  top: number,
  granularity: Granularity
): Promise<Array<{ country: string; requests: number }>> {
  const { rows } =
    granularity !== 'day'
      ? await client.query(
          `select c.country, sum(c.requests) as requests
             from plane_traffic_country_minute c
            where c.hostname = any($1::text[]) and c.bucket >= $2 and c.bucket < $3
            group by c.country
            order by requests desc, c.country
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
      : await client.query(
          `with recent as (
             select c.country, sum(c.requests) as requests
               from plane_traffic_country_minute c
               join plane_traffic_minute m
                 on m.cell_id = c.cell_id and m.hostname = c.hostname and m.bucket = c.bucket
              where c.hostname = any($1::text[]) and c.bucket >= $2 and c.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by c.country
           ), rolled as (
             select c.country, sum(c.requests) as requests
               from plane_traffic_country_day c
              where c.hostname = any($1::text[])
                and c.day >= ($2::timestamptz at time zone 'UTC')::date
                and c.day < ($3::timestamptz at time zone 'UTC')::date
                and c.day < (now() at time zone 'UTC')::date
              group by c.country
           )
           select country, sum(requests) as requests
             from (select * from recent union all select * from rolled) allrows
            group by country
            order by requests desc, country
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    country: String(row.country),
    requests: num(row.requests),
  }))
}
