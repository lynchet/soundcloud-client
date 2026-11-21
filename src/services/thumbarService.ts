import { BrowserWindow, nativeImage, type NativeImage } from 'electron';
import * as path from 'path';
import { TranslationService } from './translationService';

export class ThumbarService {
    private icons: Record<string, NativeImage> | null = null;
    private lastKey = '';

    constructor(
        private translationService: TranslationService,
        private resourcesPath: string,
        private send: (command: string) => void,
    ) {}

    private icon(name: string): NativeImage {
        if (!this.icons) {
            const load = (file: string) => nativeImage.createFromPath(path.join(this.resourcesPath, 'icons', file));
            this.icons = {
                backward: load('backward.ico'),
                forward: load('forward.ico'),
                play: load('play.ico'),
                pause: load('pause.ico'),
                like: load('heart.ico'),
                unlike: load('heart-filled.ico'),
            };
        }
        return this.icons[name];
    }

    public update(win: BrowserWindow | null, isPlaying: boolean, isLiked: boolean, hasTrack: boolean): void {
        if (!win || win.isDestroyed()) return;
        const key = `${isPlaying}|${isLiked}|${hasTrack}`;
        if (key === this.lastKey) return;
        this.lastKey = key;

        if (!hasTrack) {
            win.setThumbarButtons([]);
            return;
        }

        const t = (k: Parameters<TranslationService['translate']>[0]) => this.translationService.translate(k);

        win.setThumbarButtons([
            {
                tooltip: isLiked ? t('unlike') : t('like'),
                icon: this.icon(isLiked ? 'unlike' : 'like'),
                click: () => this.send('like'),
            },
            { tooltip: t('previous'), icon: this.icon('backward'), click: () => this.send('prev') },
            {
                tooltip: isPlaying ? t('pause') : t('play'),
                icon: this.icon(isPlaying ? 'pause' : 'play'),
                click: () => this.send('toggle'),
            },
            { tooltip: t('next'), icon: this.icon('forward'), click: () => this.send('next') },
        ]);
    }
}
