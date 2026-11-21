import { app, dialog, shell, type BrowserWindow } from 'electron';
import { EventEmitter } from 'events';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { FinishedJob, JobMeta } from './separatorService';

export interface LocalItem extends JobMeta {
    id: string;
    /** negative, so it can never collide with a SoundCloud track id in the player */
    numericId: number;
    file: string;
    kind: 'instrumental';
    durationMs: number;
    peaks: number[];
    sizeBytes: number;
    createdAt: string;
}

const FILE = /^[a-f0-9]{16}\.wav$/;

/** Instrumentals the user chose to keep: WAV files plus a small JSON index. */
export class LocalLibrary extends EventEmitter {
    readonly dir: string;
    private readonly indexPath: string;
    private items: LocalItem[] = [];

    constructor() {
        super();
        this.dir = path.join(app.getPath('userData'), 'local-files');
        this.indexPath = path.join(this.dir, 'library.json');
        fs.mkdirSync(this.dir, { recursive: true });
        try {
            const raw = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) as LocalItem[];
            this.items = Array.isArray(raw) ? raw.filter((i) => i && FILE.test(i.file)) : [];
        } catch {
            this.items = [];
        }
    }

    list(): LocalItem[] {
        // files deleted outside the app drop out of the list
        const present = this.items.filter((i) => fs.existsSync(path.join(this.dir, i.file)));
        if (present.length !== this.items.length) {
            this.items = present;
            this.save();
        }
        return [...this.items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    add(job: FinishedJob): LocalItem {
        const id = randomBytes(8).toString('hex');
        const file = `${id}.wav`;
        const dest = path.join(this.dir, file);
        try {
            fs.renameSync(job.file, dest);
        } catch {
            fs.copyFileSync(job.file, dest);
            fs.rmSync(job.file, { force: true });
        }
        let numericId = -Date.now();
        while (this.items.some((i) => i.numericId === numericId)) numericId--;
        const item: LocalItem = {
            ...job.meta,
            id,
            numericId,
            file,
            kind: 'instrumental',
            durationMs: job.durationMs,
            peaks: job.peaks,
            sizeBytes: fs.statSync(dest).size,
            createdAt: new Date().toISOString(),
        };
        this.items.push(item);
        this.save();
        return item;
    }

    remove(id: string): void {
        const item = this.items.find((i) => i.id === id);
        if (!item) return;
        fs.rmSync(path.join(this.dir, item.file), { force: true });
        this.items = this.items.filter((i) => i !== item);
        this.save();
    }

    reveal(id: string): void {
        const item = this.items.find((i) => i.id === id);
        if (item) shell.showItemInFolder(path.join(this.dir, item.file));
    }

    async exportCopy(id: string, parent: BrowserWindow | null): Promise<boolean> {
        const item = this.items.find((i) => i.id === id);
        if (!item) return false;
        // characters Windows won't allow in a file name, plus control characters
        const base = Array.from(`${item.artist ? `${item.artist} - ` : ''}${item.title} (Instrumental)`)
            .filter((ch) => ch.charCodeAt(0) >= 32 && !'<>:"/\\|?*'.includes(ch))
            .join('')
            .trim()
            .slice(0, 180);
        const options = {
            title: 'Save instrumental',
            defaultPath: path.join(app.getPath('music'), `${base || 'Instrumental'}.wav`),
            filters: [{ name: 'WAV audio', extensions: ['wav'] }],
        };
        const res = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
        if (res.canceled || !res.filePath) return false;
        await fs.promises.copyFile(path.join(this.dir, item.file), res.filePath);
        return true;
    }

    filePath(name: string): string | null {
        return FILE.test(name) ? path.join(this.dir, name) : null;
    }

    private save(): void {
        const tmp = this.indexPath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.items));
        fs.renameSync(tmp, this.indexPath);
        this.emit('changed');
    }
}
