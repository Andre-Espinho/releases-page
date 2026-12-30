# New releases

A static page listing new TV episodes and movies released since a date you pick (one month ago by default).
There is no build step.

## Host it on GitHub Pages

1. Put these files in the root of a repository.
2. In the repository, open Settings > Pages, choose "Deploy from a branch", and pick `main` and `/ (root)`.

Any other static host works the same way.

## Updating

When you change `app.js`, `config.js` or `style.css`, raise the `?v=` number beside it in `index.html`,
so browsers don't pair a new page with an old copy of the file.

## Language

Both tabs show English titles until another language is picked. TV uses the show's language in TVmaze.
Movies use the languages recorded in Wikidata; a film with none recorded appears only under "All languages".

## Settings

`config.js` sets the country for TV and which kinds of TV show are hidden.

## Sources

None of these needs a key or an account.

- TV: [TVmaze](https://www.tvmaze.com/api), CC BY-SA. Newest first, under week (Monday to Sunday) or month
  headings. Episodes of a season released on the same day share one card, such as "Name s01 e01-e08".
- Movies: [Wikidata](https://www.wikidata.org/) for release dates, in any country, and
  [Wikipedia](https://en.wikipedia.org/) for posters. Newest first. A film appears once it has an
  English Wikipedia article and an exact release date in Wikidata, so small releases can be missing.
  Most posters are copyrighted images that Wikipedia uses under fair use.
