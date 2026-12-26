import os from 'node:os';
import { join } from 'node:path';

export const dataDir = process.env.MYAI_DATA || join(os.homedir(), '.local/share/myai');
export const clientFile = process.env.MYAI_CLIENT || join(os.homedir(), '.config/myai/client.json');
