import fs from 'node:fs';
import path from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { Site, SiteProps } from '../domain/site';
import { SiteRepository } from '../application/ports';

export const SITES_FILE = Symbol('SITES_FILE');

// Tek doğruluk kaynağı repo kökünde COMMITTED sites.json (config katmanı).
// .astropress/ yalnız runtime state (audit/tasks) tutar ve ignore'lu kalır — config orada değil.
// Repo kökü, modül konumundan astro.config.mjs işaretçisine yürüyerek bulunur (cwd/dist derinliğinden bağımsız).
// Testler ASTROPRESS_SITES_FILE ile temp'e yönlendirir.
export function defaultSitesFile(): string {
  if (process.env.ASTROPRESS_SITES_FILE) return process.env.ASTROPRESS_SITES_FILE;
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, 'astro.config.mjs'))) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(dir, 'sites.json');
}

@Injectable()
export class FileSiteRepository implements SiteRepository {
  constructor(@Inject(SITES_FILE) private readonly file: string) {}

  private readAll(): Site[] {
    if (!fs.existsSync(this.file)) return [];
    const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as SiteProps[];
    return raw.map((p) => Site.create(p));
  }

  private writeAll(sites: Site[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const props: SiteProps[] = sites.map((s) => ({
      id: s.id,
      name: s.name,
      locales: [...s.locales],
      defaultLocale: s.defaultLocale,
    }));
    // Atomic: tmp + rename (issue #13 takip) — crash mid-write truncated dosya bırakmaz
    // (builds.json writeAll pattern'i ile aynı).
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(props, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  // Atomik insert (issue #13 takip): varsa EZMEZ, false döner. Tek-proses sync read-modify-write
  // → kontrol+yazım atomiktir (run-to-completion).
  async insertIfAbsent(site: Site): Promise<boolean> {
    const all = this.readAll();
    if (all.some((s) => s.id === site.id)) return false;
    this.writeAll([...all, site]);
    return true;
  }

  async save(site: Site): Promise<void> {
    const all = this.readAll();
    const i = all.findIndex((s) => s.id === site.id);
    if (i >= 0) all[i] = site;
    else all.push(site);
    this.writeAll(all);
  }

  async findById(id: string): Promise<Site | null> {
    return this.readAll().find((s) => s.id === id) ?? null;
  }

  async findAll(): Promise<Site[]> {
    return this.readAll();
  }

  async exists(id: string): Promise<boolean> {
    return this.readAll().some((s) => s.id === id);
  }
}