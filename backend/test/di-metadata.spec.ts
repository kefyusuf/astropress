import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BuildsController } from '../src/builds/builds.controller';
import { EnqueueBuild } from '../src/builds/application/enqueue-build';
import { GetBuildJob } from '../src/builds/application/get-build-job';
import { ListBuildJobs } from '../src/builds/application/list-build-jobs';
import { BuildWorker } from '../src/builds/application/build-worker';
import { ReadinessState } from '../src/health/readiness-state';

// NestJS DI regresyon guard'ı (issue #16 takip): backend emitDecoratorMetadata ile derlenir.
// Tip olarak kullanılan bir sınıf import'u `import type`'a çevrilirse (ör. bir linter autofix'i)
// TypeScript o import'u siler, design:paramtypes Object'e döner ve NestJS constructor
// enjeksiyonu çalışma zamanında bozulur — DERLEME HATASI VERMEZ. Sınıf token'lı bağımlılıklarda
// boot kırılır; @Optional parametreler sessizce undefined olur. Bu test metadata'yı doğrudan doğrular.
test('design:paramtypes: controller constructor bağımlılıkları gerçek sınıf referansları', () => {
  const types = Reflect.getMetadata('design:paramtypes', BuildsController) as unknown[];
  assert.deepEqual(types, [EnqueueBuild, GetBuildJob, ListBuildJobs]);
});

test('design:paramtypes: @Optional ReadinessState Objecte düşmez (sesizce undefined olmaz)', () => {
  const types = Reflect.getMetadata('design:paramtypes', BuildWorker) as unknown[];
  // [0] repo ve [1] runner arayüz (interface) → Object; @Inject token'ı ile çözülür.
  // [4] ReadinessState somut sınıf: import type dönüşümü burada Object üretirdi.
  assert.equal(types[4], ReadinessState);
});
