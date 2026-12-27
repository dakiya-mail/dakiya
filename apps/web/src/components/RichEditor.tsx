import Image from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { TableKit } from '@tiptap/extension-table';
import TextAlign from '@tiptap/extension-text-align';
import { BackgroundColor, Color, FontFamily, FontSize, TextStyle } from '@tiptap/extension-text-style';
import { EditorContent, mergeAttributes, Node as EditorNode, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ComponentType, type FormEvent, type MutableRefObject, type ReactNode } from 'react';
import { AlignCenterIcon, AlignLeftIcon, AlignRightIcon, BulletListIcon, ClearFormatIcon, HighlightIcon, LinkIcon, NumberedListIcon, PictureIcon, QuoteIcon, TableIcon, TextColorIcon } from './icons';
import { Avatar } from './ui';
import { t } from '../lib/i18n';
import { colourName } from '../lib/colours';
import { recipientsApi } from '../lib/api';
import { mentionTyped } from '../lib/compose';
import { getPrefs } from '../lib/prefs';
import { ownPicture, ownPictures, proxiedPicture } from '../lib/sanitize';

interface Props {
  /** What the editor starts with. Later changes to this are ignored: the editor owns the text once open. */
  initialHtml: string;
  placeholder: string;
  autoFocus: boolean;
  /** Called with the formatted and the plain version after every change. `html` is empty when nothing is written. */
  onChange: (html: string, text: string) => void;
  /** Filled in with a way to put text into the message from outside, for templates. */
  handleRef?: MutableRefObject<EditorHandle | undefined>;
  /**
   * Given when pictures can be placed in the text. Called with picture files chosen from the toolbar or pasted;
   * the owner uploads them and inserts each with the handle.
   */
  onPictures?: (files: File[]) => void;
  /**
   * Keeps pictures carried inside the text as `data:` addresses, as a signature's are. Off, such pictures are
   * dropped: pictures in a message are otherwise always files attached to it.
   */
  dataPictures?: boolean;
  /**
   * Given where people can be mentioned: typing @ and a name offers people from the user's own mail, and the one
   * chosen is written as a link to their address and passed here, to be added to the message's recipients.
   */
  onMention?: (address: string) => void;
}

/**
 * The signature, as a block of its own inside the message, so that choosing another From address can swap it
 * for that address's signature without touching anything written around it. It is sent as a plain <div>.
 */
const Signature = EditorNode.create({
  name: 'signature',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML: () => [{ tag: 'div[data-signature]' }],
  renderHTML: ({ HTMLAttributes }) => ['div', mergeAttributes(HTMLAttributes, { 'data-signature': '' }), 0],
});

/**
 * Someone mentioned with @: their name, written as a link to their address, so any mail app shows it as one. Taken
 * out and put back whole, never half a name.
 */
const Mention = EditorNode.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,
  addAttributes: () => ({ address: { default: '' }, label: { default: '' } }),
  parseHTML: () => [
    {
      tag: 'a[data-mention]',
      // Before the link it also is.
      priority: 100,
      getAttrs: (element) => ({
        address: (element.getAttribute('href') ?? '').replace(/^mailto:/i, ''),
        label: (element.textContent ?? '').replace(/^@/, ''),
      }),
    },
  ],
  renderHTML: ({ node }) => ['a', { href: `mailto:${node.attrs.address as string}`, 'data-mention': '' }, `@${node.attrs.label as string}`],
  renderText: ({ node }) => `@${node.attrs.label as string}`,
});

/** An @ being typed, by the name so far and where it is in the text, @ included. */
interface Typing {
  query: string;
  from: number;
  to: number;
}

function typingAt(editor: Editor): Typing | undefined {
  const { selection } = editor.state;
  if (!selection.empty || !selection.$from.parent.isTextblock) return undefined;
  const { $from } = selection;
  const query = mentionTyped($from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc'));
  return query === undefined ? undefined : { query, from: selection.from - query.length - 1, to: selection.from };
}

/** The people offered for an @ being typed, under the cursor. */
function MentionList({ editor, typing, keys, onChoose }: { editor: Editor; typing: Typing; keys: MutableRefObject<((event: KeyboardEvent) => boolean) | undefined>; onChoose: (address: string, name: string) => void }) {
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<number>();
  const [lookup, setLookup] = useState(typing.query);
  useEffect(() => {
    const timer = setTimeout(() => setLookup(typing.query), 120);
    return () => clearTimeout(timer);
  }, [typing.query]);
  useEffect(() => setActive(0), [typing.query]);
  const found = useQuery({
    queryKey: ['recipients', lookup],
    queryFn: () => recipientsApi.suggest(lookup),
    enabled: lookup.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  // A group is many people, and is not mentioned as one.
  const options = typing.query && found.data ? found.data.filter((r) => r.group === undefined).slice(0, 8) : [];
  const open = dismissed !== typing.from && options.length > 0;
  const current = Math.min(active, options.length - 1);
  const choose = (index: number) => {
    const person = options[index]!;
    onChoose(person.address, person.name?.trim() || person.address);
  };

  keys.current = open
    ? (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          setActive((current + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          choose(current);
          return true;
        }
        if (event.key === 'Escape') {
          // Closes the list only; the compose window stays open.
          event.stopPropagation();
          setDismissed(typing.from);
          return true;
        }
        return false;
      }
    : undefined;
  if (!open) return null;

  const at = editor.view.coordsAtPos(typing.from);
  // Under the name when there is room for the list, else over it.
  const below = at.bottom + 4 + Math.min(288, options.length * 52 + 12) < window.innerHeight;
  return (
    <ul
      role="listbox"
      aria-label={t('People to mention')}
      style={{ position: 'fixed', left: Math.max(8, Math.min(at.left, window.innerWidth - 328)), ...(below ? { top: at.bottom + 4 } : { bottom: window.innerHeight - at.top + 4 }) }}
      className="z-40 flex max-h-72 w-80 max-w-[calc(100vw-16px)] flex-col gap-px overflow-y-auto rounded-xl bg-panel-2 p-1.5 shadow-pop"
    >
      {options.map((option, index) => (
        <li
          key={option.address}
          role="option"
          aria-selected={index === current}
          // Keeps the cursor in the message while someone is clicked.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => choose(index)}
          onMouseEnter={() => setActive(index)}
          className={'flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1 ' + (index === current ? 'bg-hover' : '')}
        >
          <Avatar name={option.name ?? ''} address={option.address} src={option.pictures} size={28} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-fg">{option.name || option.address}</span>
            {option.name && <span className="truncate text-[13px] text-fg-3">{option.address}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

export interface EditorHandle {
  /** Inserts formatted text where the cursor is. */
  insert: (html: string) => void;
  /** Adds formatted text at the very end, such as a quoted original brought into the message to be edited. */
  append: (html: string) => void;
  /** Replaces the signature with another, or removes it with an empty one. One is added at the end if there was none. */
  setSignature: (html: string) => void;
  /** The text written so far, without the signature. */
  bodyText: () => string;
  /** Replaces what was written, keeping the signature. */
  setBody: (html: string) => void;
}

/** Fonts that every mail app has, or falls back from gracefully. */
const FONTS: { label: string; value: string }[] = [
  { label: t('Default font'), value: '' },
  { label: t('Sans serif'), value: 'Arial, Helvetica, sans-serif' },
  { label: t('Serif'), value: 'Georgia, "Times New Roman", serif' },
  { label: t('Wide'), value: 'Verdana, Geneva, sans-serif' },
  { label: t('Narrow'), value: '"Arial Narrow", "Helvetica Condensed", sans-serif' },
  { label: t('Fixed width'), value: '"Courier New", Courier, monospace' },
];
const SIZES: { label: string; value: string }[] = [
  { label: t('Normal size'), value: '' },
  { label: t('Small'), value: '12px' },
  { label: t('Large'), value: '18px' },
  { label: t('Huge'), value: '24px' },
];
/** Mid-tone colours, readable on the white page mail is read on and on a dark editor while writing. */
const TEXT_COLOURS = ['#d93025', '#e8710a', '#b06000', '#188038', '#129eaf', '#1a73e8', '#9334e6', '#c5221f', '#5f6368'];
/** Light colours to mark text with; the text on them is kept dark. */
const HIGHLIGHTS = ['#fff475', '#fbbc04', '#ccff90', '#a7ffeb', '#cbf0f8', '#aecbfa', '#d7aefb', '#fdcfe8', '#e8eaed'];

const selectClass = 'h-8 max-w-[132px] flex-none rounded-lg bg-transparent px-1.5 text-[13px] text-fg-2 outline-none hover:bg-hover focus:bg-hover';

/** A row of colour swatches in a small pop-up, with a way to take the colour off again. */
function ColourButton({ label, Icon, colours, current, onPick, onClear }: { label: string; Icon: ComponentType<{ size?: number }>; colours: string[]; current: string | undefined; onPick: (colour: string) => void; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => !holder.current?.contains(event.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  return (
    <div ref={holder} className="relative flex-none">
      <ToolbarButton label={label} active={open || Boolean(current)} onClick={() => setOpen((value) => !value)}>
        <span className="flex flex-col items-center">
          <Icon size={15} />
          <span className="-mt-0.5 h-[3px] w-4 rounded-full" style={{ background: current ?? 'transparent' }} />
        </span>
      </ToolbarButton>
      {open && (
        <div role="menu" aria-label={label} className="absolute top-full left-0 z-30 mt-1 flex w-[172px] flex-col gap-2 rounded-xl border border-line bg-panel p-2 shadow-menu">
          <div className="grid grid-cols-5 gap-1.5">
            {colours.map((colour) => (
              <button
                key={colour}
                type="button"
                aria-label={colourName(colour)}
                title={colourName(colour)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onPick(colour);
                  setOpen(false);
                }}
                className={'size-6 rounded-md border ' + (colour === current ? 'border-fg' : 'border-line-strong')}
                style={{ background: colour }}
              />
            ))}
          </div>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onClear();
              setOpen(false);
            }}
            className="h-8 rounded-lg px-2 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg"
          >
            {t('Remove colour')}
          </button>
        </div>
      )}
    </div>
  );
}

export function ToolbarButton({ label, active, onClick, children }: { label: string; active?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active ?? false}
      // Keeps the selection in the message while the button is pressed.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={'flex size-8 flex-none items-center justify-center rounded-lg text-[13px] ' + (active ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
    >
      {children}
    </button>
  );
}

/** Only web, mail and phone links are made; anything typed without a scheme is taken as a web address. */
export function normaliseLink(input: string): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  if (/^(https?:\/\/|mailto:|tel:)/i.test(value)) return value;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return `mailto:${value}`;
  // Refuse other schemes, such as javascript:, rather than guess.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;
  return `https://${value}`;
}

function Toolbar({ editor, onPictures }: { editor: Editor; onPictures: ((files: File[]) => void) | undefined }) {
  const pictureInput = useRef<HTMLInputElement>(null);
  const [linking, setLinking] = useState(false);
  const [href, setHref] = useState('');
  const [badLink, setBadLink] = useState(false);
  const icon = (Icon: ComponentType<{ size?: number }>) => <Icon size={16} />;

  function openLink() {
    setHref((editor.getAttributes('link').href as string | undefined) ?? '');
    setBadLink(false);
    setLinking(true);
  }

  function applyLink(event: FormEvent) {
    event.preventDefault();
    // The link box sits inside the compose form; its Enter key must not send the message.
    event.stopPropagation();
    if (!href.trim()) {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
      return setLinking(false);
    }
    const target = normaliseLink(href);
    if (!target) return setBadLink(true);
    editor.chain().focus().extendMarkRange('link').setLink({ href: target }).run();
    setLinking(false);
  }

  const block = editor.isActive('heading', { level: 1 }) ? 'h1' : editor.isActive('heading', { level: 2 }) ? 'h2' : editor.isActive('heading', { level: 3 }) ? 'h3' : 'p';
  const style = editor.getAttributes('textStyle') as { fontFamily?: string; fontSize?: string; color?: string; backgroundColor?: string };
  const inTable = editor.isActive('table');

  return (
    <div className="flex flex-none flex-col border-b border-line">
      <div role="toolbar" aria-label={t('Formatting')} className="flex flex-wrap items-center gap-0.5 px-3.5 py-1.5">
        <select
          aria-label={t('Paragraph style')}
          value={block}
          onChange={(e) => {
            const value = e.target.value;
            const chain = editor.chain().focus();
            if (value === 'p') chain.setParagraph().run();
            else chain.setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 }).run();
          }}
          className={selectClass}
        >
          <option value="p">{t('Normal text')}</option>
          <option value="h1">{t('Title')}</option>
          <option value="h2">{t('Heading')}</option>
          <option value="h3">{t('Subheading')}</option>
        </select>
        <select
          aria-label={t('Font')}
          value={FONTS.find((f) => f.value === style.fontFamily)?.value ?? ''}
          onChange={(e) => (e.target.value ? editor.chain().focus().setFontFamily(e.target.value).run() : editor.chain().focus().unsetFontFamily().run())}
          className={selectClass}
        >
          {FONTS.map((font) => (
            <option key={font.label} value={font.value}>
              {font.label}
            </option>
          ))}
        </select>
        <select
          aria-label={t('Text size')}
          value={SIZES.find((size) => size.value === style.fontSize)?.value ?? ''}
          onChange={(e) => (e.target.value ? editor.chain().focus().setFontSize(e.target.value).run() : editor.chain().focus().unsetFontSize().run())}
          className={selectClass}
        >
          {SIZES.map((size) => (
            <option key={size.label} value={size.value}>
              {size.label}
            </option>
          ))}
        </select>
        <span className="mx-1 h-5 w-px flex-none bg-line-strong" />
        <ToolbarButton label={t('Bold')} active={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}>
          <span className="font-bold">B</span>
        </ToolbarButton>
        <ToolbarButton label={t('Italic')} active={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()}>
          <span className="font-serif italic">I</span>
        </ToolbarButton>
        <ToolbarButton label={t('Underline')} active={editor.isActive('underline')} onClick={() => editor.chain().focus().toggleUnderline().run()}>
          <span className="underline underline-offset-2">U</span>
        </ToolbarButton>
        <ToolbarButton label={t('Strikethrough')} active={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()}>
          <span className="line-through">S</span>
        </ToolbarButton>
        <ColourButton
          label={t('Text colour')}
          Icon={TextColorIcon}
          colours={TEXT_COLOURS}
          current={style.color}
          onPick={(colour) => editor.chain().focus().setColor(colour).run()}
          onClear={() => editor.chain().focus().unsetColor().run()}
        />
        <ColourButton
          label={t('Highlight')}
          Icon={HighlightIcon}
          colours={HIGHLIGHTS}
          current={style.backgroundColor}
          onPick={(colour) => editor.chain().focus().setBackgroundColor(colour).run()}
          onClear={() => editor.chain().focus().unsetBackgroundColor().run()}
        />
        <span className="mx-1 h-5 w-px flex-none bg-line-strong" />
        <ToolbarButton label={t('Align left')} active={editor.isActive({ textAlign: 'left' })} onClick={() => editor.chain().focus().unsetTextAlign().run()}>
          {icon(AlignLeftIcon)}
        </ToolbarButton>
        <ToolbarButton label={t('Centre')} active={editor.isActive({ textAlign: 'center' })} onClick={() => editor.chain().focus().setTextAlign('center').run()}>
          {icon(AlignCenterIcon)}
        </ToolbarButton>
        <ToolbarButton label={t('Align right')} active={editor.isActive({ textAlign: 'right' })} onClick={() => editor.chain().focus().setTextAlign('right').run()}>
          {icon(AlignRightIcon)}
        </ToolbarButton>
        <span className="mx-1 h-5 w-px flex-none bg-line-strong" />
        <ToolbarButton label={t('Bulleted list')} active={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()}>
          {icon(BulletListIcon)}
        </ToolbarButton>
        <ToolbarButton label={t('Numbered list')} active={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
          {icon(NumberedListIcon)}
        </ToolbarButton>
        <ToolbarButton label={t('Quotation')} active={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
          {icon(QuoteIcon)}
        </ToolbarButton>
        <span className="mx-1 h-5 w-px flex-none bg-line-strong" />
        <ToolbarButton label={editor.isActive('link') ? t('Edit link') : t('Add a link')} active={editor.isActive('link') || linking} onClick={() => (linking ? setLinking(false) : openLink())}>
          {icon(LinkIcon)}
        </ToolbarButton>
        {onPictures && (
          <>
            <ToolbarButton label={t('Insert a picture')} onClick={() => pictureInput.current?.click()}>
              {icon(PictureIcon)}
            </ToolbarButton>
            <input
              ref={pictureInput}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              className="hidden"
              onChange={(e) => {
                onPictures([...(e.target.files ?? [])]);
                e.target.value = '';
              }}
            />
          </>
        )}
        <ToolbarButton label={t('Insert a table')} active={inTable} onClick={() => !inTable && editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: false }).run()}>
          {icon(TableIcon)}
        </ToolbarButton>
        <ToolbarButton label={t('Clear formatting')} onClick={() => editor.chain().focus().unsetAllMarks().clearNodes().unsetTextAlign().run()}>
          {icon(ClearFormatIcon)}
        </ToolbarButton>
      </div>

      {/* While the cursor is in a table, what can be done to it. */}
      {inTable && (
        <div role="toolbar" aria-label={t('Table')} className="flex flex-wrap items-center gap-1 px-3.5 pb-1.5 text-[13px]">
          {(
            [
              [t('Row above'), () => editor.chain().focus().addRowBefore().run()],
              [t('Row below'), () => editor.chain().focus().addRowAfter().run()],
              [t('Column left'), () => editor.chain().focus().addColumnBefore().run()],
              [t('Column right'), () => editor.chain().focus().addColumnAfter().run()],
              [t('Delete row'), () => editor.chain().focus().deleteRow().run()],
              [t('Delete column'), () => editor.chain().focus().deleteColumn().run()],
              [t('Delete table'), () => editor.chain().focus().deleteTable().run()],
            ] as const
          ).map(([label, run]) => (
            <button key={label} type="button" onMouseDown={(event) => event.preventDefault()} onClick={run} className="h-7 rounded-md px-2 text-fg-2 hover:bg-hover hover:text-fg">
              {label}
            </button>
          ))}
        </div>
      )}

      {linking && (
        <form onSubmit={applyLink} className="flex flex-wrap items-center gap-2 px-5 pb-2.5">
          <input
            autoFocus
            aria-label={t('Link address')}
            value={href}
            onChange={(e) => {
              setHref(e.target.value);
              setBadLink(false);
            }}
            onKeyDown={(e) => e.key === 'Escape' && setLinking(false)}
            placeholder={t('example.com/page, or leave empty to remove the link')}
            className="h-9 min-w-0 flex-[1_1_220px] rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
          />
          <button type="submit" className="h-9 flex-none rounded-lg bg-primary px-3 font-medium text-on-primary">
            {href.trim() ? t('Apply') : t('Remove link')}
          </button>
          {badLink && (
            <p role="alert" className="basis-full text-[13px] text-fg-2">
              {t('That does not look like a web address, an email address or a phone link.')}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

/** The message box of the compose window: formatted text with a small toolbar. */
/**
 * A picture on the web (in a message quoted into the text, pasted, or in a shared template) is shown while writing as it
 * is while reading: through Dakiya, so whoever put it there does not see the writer's address. The text itself keeps the
 * picture's own address, and `ownPictures` gives it back in what is saved and sent.
 */
const WebPicture = Image.extend({
  addAttributes() {
    const kept = this.parent?.() ?? {};
    return {
      ...kept,
      src: {
        default: null,
        parseHTML: (element: HTMLElement) => ownPicture(element.getAttribute('src') ?? '') || null,
        renderHTML: ({ src }: Record<string, unknown>) => ({ src: typeof src === 'string' && /^(https?:)?\/\//i.test(src) && getPrefs().imageProxy ? proxiedPicture(src) : src }),
      },
    };
  },
});

export function RichEditor({ initialHtml, placeholder, autoFocus, onChange, handleRef, onPictures, dataPictures = false, onMention }: Props) {
  // Kept in a ref so the editor, which is set up once, always calls the current handler.
  const pictures = useRef(onPictures);
  pictures.current = onPictures;
  const mentioned = useRef(onMention);
  mentioned.current = onMention;
  const [typing, setTyping] = useState<Typing>();
  const mentionKeys = useRef<((event: KeyboardEvent) => boolean) | undefined>(undefined);
  const look = (current: Editor) => {
    if (!mentioned.current) return;
    const now = typingAt(current);
    setTyping((was) => (was?.query === now?.query && was?.from === now?.from ? was : now));
  };
  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        // Mail is not a document: three heading sizes are enough, and no code blocks or rules.
        heading: { levels: [1, 2, 3] },
        code: false,
        codeBlock: false,
        horizontalRule: false,
        link: { openOnClick: false, autolink: true, protocols: ['http', 'https', 'mailto', 'tel'], HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' } },
      }),
      Placeholder.configure({ placeholder }),
      // Pictures are only ever ones the writer attached; nothing is embedded as data or loaded from elsewhere.
      // A corner of a picture drags to resize it, keeping its shape.
      WebPicture.configure({ allowBase64: dataPictures, inline: false, resize: { enabled: true, directions: ['bottom-right', 'bottom-left', 'top-right', 'top-left'], minWidth: 40, minHeight: 40, alwaysPreserveAspectRatio: true } }),
      TextStyle,
      FontFamily,
      FontSize,
      Color,
      BackgroundColor,
      TextAlign.configure({ types: ['heading', 'paragraph'], alignments: ['left', 'center', 'right'] }),
      TableKit.configure({ table: { resizable: false } }),
      Signature,
      Mention,
    ],
    content: initialHtml,
    // The cursor starts on the first line, above any signature or quoted message.
    autofocus: autoFocus ? 'start' : false,
    // Redraw on every change so the toolbar shows what is active at the cursor.
    shouldRerenderOnTransaction: true,
    editorProps: {
      attributes: { class: 'dk-editor', role: 'textbox', 'aria-multiline': 'true', 'aria-label': t('Message') },
      // While people are offered for an @, the arrows, Enter, Tab and Escape choose among them.
      handleKeyDown: (_view, event) => mentionKeys.current?.(event) ?? false,
      // A pasted screenshot or copied picture goes into the text, where the owner allows pictures.
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith('image/'));
        if (files.length === 0 || !pictures.current) return false;
        event.preventDefault();
        pictures.current(files);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => {
      onChange(current.isEmpty ? '' : ownPictures(current.getHTML()), current.getText({ blockSeparator: '\n' }));
      look(current);
    },
    onSelectionUpdate: ({ editor: current }) => look(current),
    onBlur: () => setTyping(undefined),
  });

  useEffect(() => {
    if (!handleRef || !editor) return;
    /** Where the signature starts, or the end when there is none. */
    const bodyEnd = () => {
      let end = editor.state.doc.content.size;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'signature' && pos < end) end = pos;
        return end === editor.state.doc.content.size;
      });
      return end;
    };
    handleRef.current = {
      bodyText: () => editor.state.doc.textBetween(0, bodyEnd(), '\n\n').trim(),
      setBody: (html) => editor.chain().insertContentAt({ from: 0, to: bodyEnd() }, html).focus('start').run(),
      insert: (html) => editor.chain().focus().insertContent(html).run(),
      append: (html) => editor.chain().insertContentAt(editor.state.doc.content.size, html).focus('end').run(),
      setSignature: (html) => {
        let found: { from: number; to: number } | undefined;
        editor.state.doc.descendants((node, pos) => {
          if (found) return false;
          if (node.type.name === 'signature') {
            found = { from: pos, to: pos + node.nodeSize };
            return false;
          }
          return true;
        });
        const block = html ? `<div data-signature="">${html}</div>` : '';
        if (found) {
          if (block) editor.chain().insertContentAt(found, block).run();
          else editor.chain().deleteRange(found).run();
        } else if (block) {
          editor.chain().insertContentAt(editor.state.doc.content.size, block).run();
        }
      },
    };
    return () => {
      handleRef.current = undefined;
    };
  }, [editor, handleRef]);

  if (!editor) return <div className="dk-editor flex-1 text-fg-3">{placeholder}</div>;
  return (
    <>
      <Toolbar editor={editor} onPictures={onPictures} />
      <EditorContent editor={editor} className="min-h-0 flex-1 overflow-y-auto" />
      {typing && (
        <MentionList
          editor={editor}
          typing={typing}
          keys={mentionKeys}
          onChoose={(address, label) => {
            editor
              .chain()
              .focus()
              .insertContentAt({ from: typing.from, to: typing.to }, [{ type: 'mention', attrs: { address, label } }, { type: 'text', text: ' ' }])
              .run();
            setTyping(undefined);
            mentionKeys.current = undefined;
            mentioned.current?.(address);
          }}
        />
      )}
    </>
  );
}
