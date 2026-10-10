import { BrowserWindow, nativeImage, type NativeImage, type WebContentsView } from 'electron';
import * as path from 'path';
import { TranslationService } from './translationService';
import { RESOURCES_PATH } from '../main';

export class ThumbarService {
    private translationService: TranslationService;
    private icons: Record<string, NativeImage> | null = null;
    private lastKey = '';

    constructor(translationService: TranslationService) {
        this.translationService = translationService;
    }

    private icon(name: string): NativeImage {
        if (!this.icons) {
            const load = (file: string) => nativeImage.createFromPath(path.join(RESOURCES_PATH, 'icons', file));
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

    public updateThumbarButtons(
        win: BrowserWindow | null,
        isPlaying: boolean,
        isLiked: boolean,
        view: WebContentsView | null,
    ): void {
        if (!win || win.isDestroyed() || !view) return;
        const key = `${isPlaying}|${isLiked}`;
        if (key === this.lastKey) return;
        this.lastKey = key;

        const t = (k: Parameters<TranslationService['translate']>[0]) => this.translationService.translate(k);
        const click = (selector: string) => () => {
            view.webContents
                .executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.click();`)
                .catch(() => {});
        };

        win.setThumbarButtons([
            {
                tooltip: isLiked ? t('unlike') : t('like'),
                icon: this.icon(isLiked ? 'unlike' : 'like'),
                click: click('.playbackSoundBadge__like'),
            },
            { tooltip: t('previous'), icon: this.icon('backward'), click: click('.skipControl__previous') },
            {
                tooltip: isPlaying ? t('pause') : t('play'),
                icon: this.icon(isPlaying ? 'pause' : 'play'),
                click: click('.playControl'),
            },
            { tooltip: t('next'), icon: this.icon('forward'), click: click('.skipControl__next') },
        ]);
    }
}
