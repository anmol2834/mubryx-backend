import 'dotenv/config';
import { applyPendingPrismaMigrations } from './prisma-migrations';

async function main(): Promise<void> {
  const dryRun =
    process.argv.includes('--status') || process.argv.includes('status');
  const result = await applyPendingPrismaMigrations(console, { dryRun });

  if (dryRun) {
    if (result.pending.length === 0) {
      console.log(
        `Database schema is up to date (${result.alreadyAppliedCount} migrations applied).`,
      );
      return;
    }
    console.log(
      `Pending migrations (${result.pending.length}): ${result.pending.join(', ')}`,
    );
    process.exitCode = 1;
    return;
  }

  if (result.applied.length > 0) {
    console.log(`Successfully applied ${result.applied.length} migration(s).`);
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
