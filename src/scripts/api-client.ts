/**
 * Quản lý API key cho phần mềm tích hợp.
 *
 * Trong Docker:
 *   docker compose exec app node dist/scripts/api-client.js create <tên>
 *   docker compose exec app node dist/scripts/api-client.js list
 *   docker compose exec app node dist/scripts/api-client.js rotate <tên>
 *   docker compose exec app node dist/scripts/api-client.js revoke <tên>
 */
import { prisma } from '../db/prisma';
import {
  createClient,
  listClients,
  revokeClient,
  rotateClient,
} from '../services/api-client.service';

const USAGE = `Cách dùng:
  create <tên>   Tạo key cho phần mềm mới (VD: create mes)
  list           Liệt kê các phần mềm và lần gọi gần nhất
  rotate <tên>   Cấp key mới, key cũ mất hiệu lực
  revoke <tên>   Thu hồi quyền truy cập`;

function printKey(name: string, key: string): void {
  console.log(`\nAPI key cho "${name}" (CHỈ HIỆN 1 LẦN — lưu lại và gửi cho bên tích hợp):\n`);
  console.log(`  ${key}\n`);
  console.log(`Gửi kèm mỗi request:  x-api-key: ${key}`);
  console.log(`hoặc:                 Authorization: Bearer ${key}\n`);
}

async function main(): Promise<void> {
  const [command, name] = process.argv.slice(2);
  const needName = ['create', 'rotate', 'revoke'].includes(command ?? '');
  if (needName && !/^[a-z0-9][a-z0-9._-]{1,49}$/i.test(name ?? '')) {
    throw new Error('Tên client: 2-50 ký tự, chỉ gồm chữ, số, dấu . _ -');
  }

  switch (command) {
    case 'create':
      printKey(name, await createClient(name));
      break;
    case 'rotate':
      printKey(name, await rotateClient(name));
      break;
    case 'revoke':
      await revokeClient(name);
      console.log(`Đã thu hồi "${name}" (có hiệu lực trong tối đa 1 phút).`);
      break;
    case 'list': {
      const rows = await listClients();
      if (rows.length === 0) console.log('Chưa có client nào.');
      console.table(
        rows.map((r) => ({
          name: r.name,
          key: `${r.keyPrefix}…`,
          status: r.active ? 'active' : 'revoked',
          created: r.createdAt.toISOString(),
          lastUsed: r.lastUsedAt?.toISOString() ?? '-',
        }))
      );
      break;
    }
    default:
      console.log(USAGE);
      process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(`Lỗi: ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
