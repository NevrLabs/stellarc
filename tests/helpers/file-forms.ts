/** The forms in which a text of Kaneo's has the address of a file, here as LINK.
 * The import has to change the address in every one (import-kaneo-files.test.ts),
 * and the web app has to show what it is (web-attachments.test.ts): the kind, the
 * name and the destination, which is LINK if none is given, and the text that
 * stays around them. */
export const FORMS: readonly {
	text: string;
	shown: readonly (readonly ["picture" | "file", string, string?])[];
	rest?: string;
}[] = [
	{ text: "![a picture](LINK)", shown: [["picture", "a picture"]] },
	{ text: "![image](LINK 'with a title')", shown: [["picture", "image"]] },
	{ text: '![](LINK "shot.png")', shown: [["picture", "shot.png"]] },
	{ text: "![ ](LINK 'shot.png')", shown: [["picture", "shot.png"]] },
	{ text: "![  ](LINK '  ')", shown: [["picture", "Picture"]] },
	{ text: "![](LINK)", shown: [["picture", "Picture"]] },
	{ text: "![shot [1].png](LINK)", shown: [["picture", "shot [1].png"]] },
	{
		text: "![x](LINK?download=1) ![y](LINK#top)",
		shown: [
			["picture", "x", "LINK?download=1"],
			["picture", "y", "LINK#top"],
		],
		rest: " ",
	},
	{ text: "[a file.pdf](LINK)", shown: [["file", "a file.pdf"]] },
	{ text: "[a [1].pdf](LINK 'x')", shown: [["file", "a [1].pdf"]] },
	{ text: "[ ](LINK)", shown: [["file", "File"]] },
	{ text: "[LINK](LINK)", shown: [["file", "LINK"]] },
	{
		text: '<img src="LINK" alt="a &quot;b&quot; &amp;lt;" title="c.png" width="320">',
		shown: [["picture", 'a "b" &lt;']],
	},
	{ text: "<img alt='x' src='LINK'>", shown: [["picture", "x"]] },
	{
		text: '<img src="LINK" alt=" " title="c.png">',
		shown: [["picture", "c.png"]],
	},
	{
		text: '<img\n\tsrc="LINK"\n\talt="shot\n.png"> and',
		shown: [["picture", "shot .png"]],
		rest: " and",
	},
	// As Kaneo writes it, without the quote after the size.
	{
		text: '\n<kaneo-attachment url="LINK" filename="a &gt; b.pdf" mime-type="application/pdf" size="12 />\n',
		shown: [["file", "a > b.pdf"]],
	},
	{
		text: '<kaneo-attachment url="LINK" filename="a &amp; *b*.pdf" mime-type="x" size="12 />',
		shown: [["file", "a & *b*.pdf"]],
	},
	{
		text: '<kaneo-attachment data-type="attachment-card" data-url="LINK" data-filename="b.pdf" url="LINK"></kaneo-attachment>',
		shown: [["file", "b.pdf"]],
	},
	{ text: '<kaneo-attachment url="LINK">', shown: [["file", "File"]] },
	{ text: '<kaneo-embed url="LINK" mode="link" />', shown: [["file", "LINK"]] },
	// Bare, in running text. The marks around it are text as everywhere here.
	{ text: "LINK", shown: [["file", "LINK"]] },
	{
		text: "Look at LINK, or at (LINK). Or LINK?",
		shown: [
			["file", "LINK"],
			["file", "LINK"],
			["file", "LINK"],
		],
		rest: "Look at , or at (). Or ?",
	},
	{
		text: "_LINK_ and **LINK** and ~~LINK~~ and __LINK__",
		shown: [
			["file", "LINK"],
			["file", "LINK"],
			["file", "LINK"],
			["file", "LINK"],
		],
		rest: "__ and **** and ~~~~ and ____",
	},
	{
		text: "a hard break after LINK\\\nhere",
		shown: [["file", "LINK"]],
		rest: "a hard break after \\\nhere",
	},
	{
		text: "# LINK\n\n- LINK\n  1. LINK\n\n> LINK",
		shown: [
			["file", "LINK"],
			["file", "LINK"],
			["file", "LINK"],
			["file", "LINK"],
		],
		rest: "# \n\n- \n  1. \n\n> ",
	},
	{
		text: "| a | b |\n|---|---|\n| LINK | ![](LINK) |",
		shown: [
			["file", "LINK"],
			["picture", "Picture"],
		],
		rest: "| a | b |\n|---|---|\n|  |  |",
	},
	// Hardly anybody wrote these in Kaneo, whose editor writes none of them. So
	// their marks stay text, and the address in them is a link.
	{ text: "<LINK>", shown: [["file", "LINK"]], rest: "<>" },
	{
		text: "[![a](LINK)](LINK)",
		shown: [
			["picture", "a"],
			["file", "LINK"],
		],
		rest: "[]()",
	},
	{
		text: "[a](<LINK>) [b][c]\n\n[c]: LINK",
		shown: [
			["file", "LINK"],
			["file", "LINK"],
		],
		rest: "[a](<>) [b][c]\n\n[c]: ",
	},
	{
		text: '<a href="LINK">a file</a>',
		shown: [["file", "LINK"]],
		rest: '<a href="">a file</a>',
	},
	{
		text: "<p>LINK</p>\n<ul><li>LINK<br>LINK</li></ul>",
		shown: [
			["file", "LINK"],
			["file", "LINK"],
			["file", "LINK"],
		],
		rest: "<p></p>\n<ul><li><br></li></ul>",
	},
	{
		// Without a destination it stays as it is written.
		text: '> <img alt="a"\n> src="LINK">',
		shown: [
			["picture", "a", ""],
			["file", "LINK"],
		],
		rest: '>  src="">',
	},
];
