
export interface SeedTarget {
  host: string;
  port: string | null;
  database: string;
}

export function parseDatabaseUrl(url: string): SeedTarget | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return {
      host: u.hostname,
      port: u.port || (u.protocol === 'mysql:' || u.protocol === 'mariadb:' ? '3306' : null),
      database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    };
  } catch {
    return null;
  }
}

export function formatTarget(target: SeedTarget | null): string {
  if (!target) return '(connection could not be detected — check config/DATABASE_URL)';
  const port = target.port ? `:${target.port}` : '';
  return `host=${target.host}${port} database=${target.database}`;
}
