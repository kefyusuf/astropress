import { Inject, Injectable } from '@nestjs/common';
import { Site, SiteProps } from '../domain/site';
import { SiteAlreadyExistsError } from '../domain/errors';
import { SITE_REPOSITORY, SiteRepository } from './ports';

// Atomik kayıt (issue #13 takip): çakışma kontrolü repo katmanında.
@Injectable()
export class RegisterSite {
  constructor(@Inject(SITE_REPOSITORY) private readonly repo: SiteRepository) {}

  async execute(input: SiteProps): Promise<Site> {
    const site = Site.create(input);
    // Eski akış: exists() + save() yarışı — eşzamanlı ikinci istek veriyi sessizce ezdi.
    // Yeni akış: tek atomik adım, kaybetme 409 SiteAlreadyExistsError döner.
    const inserted = await this.repo.insertIfAbsent(site);
    if (!inserted) {
      throw new SiteAlreadyExistsError(site.id);
    }
    return site;
  }
}