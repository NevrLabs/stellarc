# Credits

Stellarc builds on other people's work. "Code" means their source is in this
repository, or will be when that part lands, and their license notice stays with
it. "Ideas" means we learned from how it works and wrote our own.

| Part of Stellarc | Comes from | What we took |
|---|---|---|
| Workbench | Forked from [T3 Code](https://github.com/pingdotgg/t3code) | Code and ideas: the look and flow of agent sessions |
| Boards | Inspired by [Kaneo](https://github.com/usekaneo/kaneo) | Design ideas. The new boards and server are our own |
| Agents and machines | Inspired by [Multica](https://github.com/multica-ai/multica) | Ideas only |

Stellarc is an unofficial project. It is not affiliated with, endorsed by or
maintained by T3 Tools, Inc., Kaneo or Multica.

## Rules for contributors

- **T3 Code:** the MIT license covers its source, not its name, logo or icons.
  Do not copy those. Start every file brought over with a line that names the
  original path and commit, so later upstream fixes can be found and compared:
  `// From T3 Code <path> @ <commit>, MIT. See CREDITS.md.`
  So far: `apps/web/src/lib/session-lifecycle.ts`.
- **Multica:** do not copy its code. Its license limits hosted and embedded
  commercial use, and its branding terms follow any interface made from its
  code. Work from its public documentation and from using the product.

## License notices

### T3 Code

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### Kaneo

`packages/kaneo-legacy`, `packages/kaneo-email`, `packages/contracts/src/legacy`,
`apps/stellarc-ui` and `i18n` still contain Kaneo code until they are deleted. This
notice goes with them.

MIT License

Copyright (c) 2024 Andrej Acevski

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
