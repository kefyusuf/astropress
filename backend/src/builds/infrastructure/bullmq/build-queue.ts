import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { createRedisConnection } from '../../../infrastructure/redis-connection';

export const BUILD_QUEUE = Symbol('BUILD_QUEUE');
export const BUILD_QUEUE_NAME = 'astropress-builds';

// BullMQ'ya geçirilen IORedis instance "shared" (caller-owned) sayılır: queue.close() connection'ı
// DISCONNECT ETMEZ. Handle leak (socket açık kalır → node --test exit etmez) olmasın diye instance'ı
// kayıt ediyoruz; closeBuildQueue teardown'da açıkça disconnect eder.
const queueConnections = new WeakMap<Queue, IORedis>();

export function createBuildQueue(url: string, retention: number): Queue {
  const connection = createRedisConnection(url);
  const queue = new Queue(BUILD_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 1, // parity: no auto-retry
      removeOnComplete: { count: retention }, // Redis memory bound (repo prune'dan bağımsız)
      removeOnFail: { count: retention },
    },
  });
  // BullMQ >=6 kuyruğun 'error' olayını dinleyici olsa da olmasa da yayar; dinleyici yoksa ham hata yığınını
  // console.error'a basar (Redis kesintisinde her yeniden denemede bir yığın — issue #16 "hata seli" ilkesine
  // aykırı). Bağlantı hataları zaten createRedisConnection'da rate-limit'li ve yapılandırılmış biçimde
  // loglanır; burada yalnız sessiz dinleyici.
  queue.on('error', () => {});
  queueConnections.set(queue, connection);
  return queue;
}

// Teardown: önce BullMQ close (listener cleanup), sonra shared connection disconnect (handle serbest).
// try/finally: queue.close() reject etse de disconnect ÇALIŞIR (error-path socket leak yok — worker teardown emsali).
export async function closeBuildQueue(queue: Queue): Promise<void> {
  try {
    await queue.close();
  } finally {
    queueConnections.get(queue)?.disconnect();
  }
}
