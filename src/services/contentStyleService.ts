import type { WebContents } from 'electron';

export interface ContentStyleOptions {
    isDark: boolean;
    hidePromotions: boolean;
    hideEventsNearYou: boolean;
    hideArtistUpsells: boolean;
    customThemeCSS: string | null;
}

const UPSELL_SELECTORS = [
    '.creatorSubscriptionsButton.header__creatorUpsell',
    '.artistConnectItem.m-upsellNextPro',
    '.dropdownMenu [href*="checkout.soundcloud.com"]',
    '.dropdownMenu *:has(> svg.profileMenu__icon path[fill="#F50"])',
    '.spotlight:has(.spotlight__upsellBanner)',
    '.spotlight__upsellBanner',
    '.spotlight__upsellCTA',
    '.sidebarContent:has(.velvetCakeIframe)',
    '.artistConnectContainer .tileGallery__sliderPeekForward',
    '.artistConnectContainer .tileGallery__sliderPeekBackward',
    '.MuiBox-root:has(a[href*="getstarted/fan-support"])',
].join(', ');

/** Splits a theme file into its `/* @target all|content|header|settings *\/` sections. */
export function splitThemeSections(css: string | null): Record<'all' | 'content' | 'header' | 'settings', string> {
    const res = { all: '', content: '', header: '', settings: '' };
    if (!css) return res;
    const regex =
        /\/\*\s*@target\s+(all|content|header|settings)\s*\*\/[\s\S]*?(?=(\/\*\s*@target\s+(?:all|content|header|settings)\s*\*\/)|$)/gi;
    let match: RegExpExecArray | null;
    let any = false;
    while ((match = regex.exec(css)) !== null) {
        any = true;
        const block = match[0];
        const target = (/@target\s+(all|content|header|settings)/i.exec(block)?.[1] || '').toLowerCase() as
            | keyof typeof res
            | '';
        if (!target) continue;
        const body = block.replace(/^[\s\S]*?\*\//, '').trim();
        res[target] += (res[target] ? '\n' : '') + body;
    }
    if (!any) res.content = css;
    return res;
}

// SoundCloud's dark theme draws secondary text at #999 on #121212, which is hard to read.
// These are its own design tokens, pushed toward more contrast and a deeper base.
const DARK_CONTRAST_CSS = `
    html.theme-dark, body.theme-dark, .theme-dark {
        --background-base: #0c0c0d;
        --surface-color: #0c0c0d;
        --surface-rgb: 12, 12, 13;
        --background-surface-color: #0c0c0d;
        --background-dark-color: #0c0c0d;
        --black-color: #0c0c0d;
        --background-surface: #19191b;
        --highlight-color: #26262a;
        --highlight-rgb: 38, 38, 42;
        --background-highlight-color: #26262a;
        --font-secondary-color: #c2c2c7;
        --secondary-color: #c2c2c7;
        --secondary-rgb: 194, 194, 199;
        --link-secondary-color: #c2c2c7;
        --link-secondary-hover-color: #ffffff;
        --link-secondary-active-color: rgba(255, 255, 255, 0.7);
    }
    html.theme-dark, body.theme-dark { background-color: #0c0c0d; }
`;

function buildBaseCss(o: ContentStyleOptions): string {
    const d = o.isDark;
    return `
        ${d ? DARK_CONTRAST_CSS : ''}
        ::-webkit-scrollbar-button { display: none; }
        ::-webkit-scrollbar { width: 10px; height: 10px; background: transparent; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb {
            background-color: ${d ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.18)'};
            border-radius: 10px;
            border: 3px solid transparent;
            background-clip: content-box;
        }
        ::-webkit-scrollbar-thumb:hover { background-color: ${d ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.3)'}; }
        ::-webkit-scrollbar-corner { background: transparent; }
        ${o.hidePromotions ? '.banner.m-promotion, .l-product-banners { display: none !important; }' : ''}
        ${o.hideEventsNearYou ? '.velvetCakeModule { display: none !important; }' : ''}
        ${o.hideArtistUpsells ? `${UPSELL_SELECTORS} { display: none !important; }` : ''}
    `;
}

/** Applies dark/light mode, ad/upsell hiding and custom theme CSS inside the SoundCloud page. */
export function applyContentStyle(contents: WebContents, o: ContentStyleOptions): void {
    const sections = splitThemeSections(o.customThemeCSS);
    const payload = {
        isDark: o.isDark,
        baseCss: buildBaseCss(o),
        themeCss: [sections.all, sections.content].filter(Boolean).join('\n'),
        hideUpsells: o.hideArtistUpsells,
    };

    // payload goes through JSON so theme CSS can't break out of the script
    const script = `
        (function(p) {
            try {
                var root = document.documentElement;
                root.classList.toggle('theme-light', !p.isDark);
                root.classList.toggle('theme-dark', p.isDark);
                if (document.body) {
                    document.body.classList.toggle('theme-light', !p.isDark);
                    document.body.classList.toggle('theme-dark', p.isDark);
                }
                ['--background-base', '--background-surface', '--text-base'].forEach(function(v) {
                    root.style.removeProperty(v);
                });

                function upsert(id, css) {
                    var el = document.getElementById(id);
                    if (!css || !css.trim()) { if (el) el.remove(); return; }
                    if (!el) { el = document.createElement('style'); el.id = id; document.head.appendChild(el); }
                    el.textContent = css;
                }
                upsert('scrpc-base-style', p.baseCss);
                upsert('custom-theme-style', p.themeCss);

                if (window.__scrpcUpsellTimer) clearInterval(window.__scrpcUpsellTimer);
                if (!p.hideUpsells) return;
                window.__scrpcUpsellTimer = setInterval(function() {
                    document.querySelectorAll('iframe[title="Artist tools"], iframe[title="Sidebar modules"]').forEach(function(frame) {
                        try {
                            var doc = frame.contentDocument;
                            var container = frame.closest('.webiEmbeddedModuleContainer');
                            if (!doc || !container) return;
                            if (!doc.getElementById('scrpc-iframe-style')) {
                                var s = doc.createElement('style');
                                s.id = 'scrpc-iframe-style';
                                s.textContent = '.MuiBox-root:has(a[href*="getstarted/fan-support"]) { display: none !important; }';
                                doc.head.appendChild(s);
                            }
                            container.style.display = doc.querySelector('svg[aria-label="Paywalled feature"]') ? 'none' : '';
                        } catch (e) {}
                    });
                }, 1500);
            } catch (e) {
                console.error('[scrpc] style apply failed', e);
            }
        })(${JSON.stringify(payload)});
    `;

    contents.executeJavaScript(script).catch(() => {});
}
