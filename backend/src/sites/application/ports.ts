import { Site } from '../domain/site';

export const SITE_REPOSITORY = Symbol('SITE_REPOSITORY');

export interface SiteRepository {
  save(site: Site): Promise<void>;
  // Atomik insert (issue #13 takip): varsa EZMEZ, false döner. Register-site TOCTOU'suz
  // SiteAlreadyExistsError alır — exists()+save() yarışında ikinci istek veriyi ezerdi.
  insertIfAbsent(site: Site): Promise<boolean>;
  findById(id: string): Promise<Site | null>;
  findAll(): Promise<Site[]>;
  exists(id: string): Promise<boolean>;
}