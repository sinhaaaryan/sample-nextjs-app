import { describe, expect, it } from 'vitest'
import { findAsk } from './closing'

const asks: [string, string, RegExp][] = [
  ['a plain question', 'I looked at both. Should I use Postgres or SQLite?', /Postgres or SQLite/],
  ['an offer', 'All tests pass now.\n\nWould you like me to also update the README?', /update the README/],
  ['want me to', 'Done. The bug was an off-by-one in `slice`. Want me to open a PR?', /open a PR/],
  ['a file name', 'Both are real bugs.\n\nShould I fix both in `src/money.js` and re-run the tests?', /^Should I fix both in src\/money\.js and re-run the tests\?$/],
  ['options after the question', 'There are two ways to do this. Which would you prefer?\n\n1. **Rewrite** the parser\n2. Patch the lexer', /Which would you prefer/],
  ['options, then a recommendation', 'Which approach should I take?\n\n- A: keep the cache\n- B: drop it\n\nI recommend B, because it is simpler.', /Which approach/],
  ['short afterthought', 'Shall I go ahead and delete the old table? It has 12 rows, all from last year.', /delete the old table/],
  ['no question mark', 'I found two candidates.\n\nLet me know which one you want and I will continue.', /which one you want/],
  ['how to proceed', "The migration would drop a column. Let me know how you'd like to proceed.", /proceed/],
  ['please confirm', 'This removes 40 files. Please confirm before I continue.', /confirm/],
  ['needs credentials', 'The deploy script needs a token.\n\nI need you to set `API_TOKEN` in the environment.', /API_TOKEN/],
  ['waiting', "The plan is above. I'll wait for your go-ahead before touching production.", /go-ahead/],
  ['soft offer', 'Implemented the endpoint and its tests.\n\nIf you want, I can also add rate limiting.', /rate limiting/],
  ['offer the other way round', 'Fixed. I can also backport this to 2.x if you like.', /backport/],
  ['next steps to pick from', "Build passes.\n\nIf you'd like, I can next:\n1. Add integration tests\n2. Split the module", /I can next/],
  ['let me know if I should', 'The flag is off by default. Let me know if you want it on.', /want it on/],
  ['open questions list', 'Draft is in docs/spec.md.\n\n## Open questions\n\n1. Should sessions expire?\n2. Do we support SSO in v1?', /sessions expire/],
  ['bold question', 'Both work.\n\n**Do you want the strict or the lenient version?**', /strict or the lenient/],
  ['question then courtesy', 'Should I also remove the feature flag? Let me know if you have any questions.', /feature flag/],
  ['ends in a bare question', 'I could not find a config file. Where is it kept?', /Where is it kept/],
  ['yes or no', 'Ready to publish version 2.0.0 to npm (yes/no)', /publish/],
  ['up to you', "Tabs or spaces are both possible here; it's up to you.", /up to you/],
  ['question followed by code', 'Is this the shape you had in mind?\n\n```ts\ntype A = { b: string }\n```', /shape you had in mind/],
  ['typographic apostrophes', 'Done. I’ll wait for your decision on the schema.', /decision/],
  ['Spanish', 'He terminado la migración. ¿Quieres que borre la tabla antigua?', /tabla antigua/],
  ['Japanese', '修正が完了しました。プルリクエストを作成しますか？', /プルリクエスト/],
  ['question with parentheses', 'Should I squash the commits (there are 14)?', /squash/],
  ['long report, question last', `${'Updated another module and its tests. '.repeat(300)}\n\nShould I merge it?`, /merge it/],
]

const reports: [string, string][] = [
  ['a summary', 'Added the endpoint, wrote 4 tests, and all 212 tests pass.'],
  ['nothing', ''],
  ['courtesy questions', 'The refactor is done. Let me know if you have any questions!'],
  ['courtesy changes', "Done. Let me know if you'd like any changes."],
  ['anything else', 'All green. Is there anything else I can help you with?'],
  ['anything else, casual', 'Pushed to main. Anything else?'],
  ['run into issues', 'It is deployed. Let me know if you run into any issues.'],
  ['looks off', 'Colours updated; tell me if something looks off.'],
  ['rhetorical heading', '## What changed?\n\n- Moved the parser\n- Added tests'],
  ['bold rhetorical heading', '**Why did it fail?**\n\nThe cache key left out the locale, so two pages shared an entry.'],
  ['rhetorical question, answered', 'Why did this only happen in CI? The runner has no locale set. I now set one explicitly.'],
  ['question early on, long report after', `You asked: should we cache this? ${'The endpoint is called once per page and takes 3 ms. '.repeat(10)}`],
  ['question mark in code', 'Replaced the branch with `a ? b : c`'],
  ['question in a code block', 'The prompt now reads:\n\n```\nDo you want to continue?\n```'],
  ['quoted question', 'I renamed the button to "Are you sure?"'],
  ['quoted question mid sentence', 'The dialog that says "Delete this file?" now has a cancel button.'],
  ['url with a query', 'The page is at https://example.com/search?q=hexes'],
  ['what you can do', 'You can now run `npm run dev` and open the page. The settings are under Preferences.'],
  ['block quote', 'I replied to the reviewer:\n\n> Is this needed?\n\nand removed the check.'],
  ['FAQ entries', 'Wrote the FAQ with these entries:\n\n- How do I install it?\n- What does it cost?\n- Added a contact link\n- Fixed the footer\n- Removed the banner'],
  ['a user-facing feature', 'Users can now choose which theme they prefer. The choice is stored locally.'],
  ['self question', 'I checked whether the lock is needed. It is not, so I removed it.'],
]

describe('findAsk', () => {
  it.each(asks)('sees a question: %s', (_, text, expected) => {
    expect(findAsk(text)).toMatch(expected)
  })

  it.each(reports)('sees a report: %s', (_, text) => {
    expect(findAsk(text)).toBeUndefined()
  })

  it('is quick on very long messages', () => {
    const start = performance.now()
    findAsk(`${'word "quoted? text" and `code?` more. '.repeat(20_000)}\n\nDone.`)
    for (const char of ['(', '*', '"', '[', '`', '- ', '? ', 'if you want ']) findAsk(char.repeat(50_000))
    expect(performance.now() - start).toBeLessThan(1500)
  })
})
