import * as fs from 'fs';

const FILE = '/run/twilingcrypts-bot/posts.json';
const MAX_BYTES = 4 * 1024 * 1024;
const TMPFS_MAGIC = 0x01021994;

// Only message bookkeeping is checkpointed. /run is RAM, not persistent disk.
export class RamPostState {
  constructor(file: string) {
    if (
      file !== FILE ||
      fs.statfsSync('/run/twilingcrypts-bot').type !== TMPFS_MAGIC
    )
      throw new Error(
        'Bot post registry requires its dedicated tmpfs directory',
      );
  }

  read(): unknown {
    try {
      if (fs.statSync(FILE).size > MAX_BYTES)
        throw new Error('Bot post registry exceeds its memory limit');
      return JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      throw new Error('Bot post registry could not be restored');
    }
  }

  write(value: unknown): void {
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > MAX_BYTES)
      throw new Error('Bot post registry exceeds its memory limit');
    const temporary = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, data, { mode: 0o600 });
    fs.renameSync(temporary, FILE);
  }
}
