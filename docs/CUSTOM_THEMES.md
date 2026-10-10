# Custom Themes

You can customize the appearance of the SoundCloud UI by creating and loading CSS theme files.

## How to Use Custom Themes

1. Open Settings (`F1`) → **Themes and plugins**
2. Click **Open** next to "Themes folder" and drop your `.css` files in
3. Click **Rescan**, then pick the theme from the dropdown

Themes apply immediately and hot-reload when you save the file. They style the SoundCloud page only; the app frame
around it (sidebar, title bar, effects panel) isn't themeable. `/* @target header */` and `/* @target settings */`
sections from older themes are ignored.

## Creating Custom Themes

Custom themes are standard CSS files that can modify the appearance of SoundCloud. Here are some tips for creating your
own themes:

### Basic Structure

```css
/* Your Custom Theme Name */
/* Description of what your theme does */

/* Target SoundCloud elements */
body {
    background-color: #your-color !important;
}

.header {
    background: linear-gradient(135deg, #color1 0%, #color2 100%) !important;
}
```

### Important Notes

- Use `!important` declarations to ensure your styles override SoundCloud's default styles
- SoundCloud's class names may change, so themes might need updates occasionally
- Test your themes thoroughly to ensure they work across different pages

### Common Elements to Customize

- `body` - Main background
- `.header` - Top navigation bar
- `.sidebar` - Left sidebar
- `.soundList__item`, `.trackItem` - Track cards
- `.playButton`, `.sc-button-play` - Play buttons
- `.progressBar`, `.playbackTimeline` - Progress bars
- `::-webkit-scrollbar` - Scrollbars

## Theme Locations

Themes are stored in your user data directory:

- **Windows**: `%APPDATA%\soundcloud-client\themes\`

## Troubleshooting

### Theme Not Loading

1. Ensure the file has a `.css` extension
2. Check that the CSS syntax is valid
3. Try refreshing themes in the settings
4. Restart the application if necessary

### Theme Not Working

1. Verify you're using `!important` declarations
2. Check browser developer tools for CSS conflicts
3. SoundCloud may have updated their class names

### Reverting to Default

Select "No Theme" from the dropdown to remove all custom styling.

## Advanced Features

### CSS Variables

Some themes may use CSS custom properties:

```css
:root {
    --primary-color: #ff6b35;
    --secondary-color: #ff4500;
}
```

### Animations

Add custom animations:

```css
@keyframes fadeIn {
    from {
        opacity: 0;
    }
    to {
        opacity: 1;
    }
}

.my-element {
    animation: fadeIn 0.3s ease-in;
}
```

## Contributing Themes

Feel free to share themes you've created — if you'd like your theme included in the project, open a pull request adding
your `.css` file under the `themes/` folder (or send it in an issue/attachment). I'll review submissions and merge
themes that are well-made and follow the guidelines above.

Guidelines for contribution:

- Include a short header comment at the top of your `.css` with the theme name and a one-line description.
- Keep changes scoped to styling only (no scripts or binary files).
- Prefer reasonably named CSS selectors and document any assumptions in the comment block.

If your theme is accepted I'll add it to the repository so other users can enjoy it. Thanks for contributing!
