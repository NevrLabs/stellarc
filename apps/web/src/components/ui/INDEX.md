# src/components/ui — the primitives index

One line per component (index-in-sync, `outtrue/index-in-sync`): a new component file in this folder needs its line here, and a line here needs its file.

- **button**: the owned button primitive — shadcn-style Button over the ported `.btn`/`.ghost`/`.pri` token classes, `variant` and `size` as value props. `button.tsx`
- **icon**: the mockup's `svg.i` — a lucide fixture icon at 16px (14px with `size="sm"`), stroke 1.75, `flex-none`, aria-hidden. `icon.tsx`
- **menu**: the dropdown menu wrapper on Base UI — the primitives folder's recorded wrapper contract, with the trigger chrome owned via the variant prop. `menu.tsx`
