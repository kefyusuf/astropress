import { Controller, Get, HttpCode, HttpStatus, Param, Post, Headers, Res } from '@nestjs/common';
import { EnqueueBuild } from './application/enqueue-build';
import { GetBuildJob } from './application/get-build-job';
import { ListBuildJobs } from './application/list-build-jobs';

@Controller('builds')
export class BuildsController {
  constructor(
    private readonly enqueueBuild: EnqueueBuild,
    private readonly getBuildJob: GetBuildJob,
    private readonly listBuildJobs: ListBuildJobs,
  ) {}


  // POST /builds (issue #13 takip): 202 Accepted + Location — iş kabul edildi ama tamamlanmadı;
  // Location job'un GET adresini verir. Idempotency-Key: aynı anahtar aynı job'u döner.
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async enqueue(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    // Yapısal tip: express Response taşır ama @types/express declarations gerektirmez.
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void },
  ) {
    const job = await this.enqueueBuild.execute({ idempotencyKey });
    res.setHeader('Location', '/builds/' + job.id);
    return job;
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.getBuildJob.execute(id);
  }

  @Get()
  list() {
    return this.listBuildJobs.execute();
  }
}