import { useId, type ReactNode, type SVGProps } from 'react';

type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number };

function icon(paths: ReactNode) {
  return function Icon({ size = 16, ...props }: IconProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        {...props}
      >
        {paths}
      </svg>
    );
  };
}

export const LogoIcon = icon(
  <>
    <rect x="3" y="5" width="18" height="14" rx="3" />
    <path d="m3.5 8 8.5 5.5L20.5 8" />
  </>,
);
export const SearchIcon = icon(
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </>,
);
export const InboxIcon = icon(
  <>
    <path d="M3 13.5 5.5 5h13L21 13.5V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4.5Z" />
    <path d="M3 13.5h5l1 2.5h6l1-2.5h5" />
  </>,
);
export const BulletListIcon = icon(
  <>
    <path d="M9 6h11M9 12h11M9 18h11" />
    <path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01" strokeWidth={2.6} />
  </>,
);
export const NumberedListIcon = icon(
  <>
    <path d="M10 6h10M10 12h10M10 18h10" />
    <path d="M4 4.5 5.5 4v4M4 8h3M4 14.5c0-1 3-1 3 .3 0 .9-3 1.7-3 3.200h3" strokeWidth={1.3} />
  </>,
);
export const QuoteIcon = icon(<path d="M5 5v14M10 8h9M10 12h9M10 16h6" />);
export const LinkIcon = icon(
  <>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.700l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.700l1-1" />
  </>,
);
export const ClearFormatIcon = icon(<path d="M6 5h12M12 5 9 19M5 19h8M15.5 14.500l5 5M20.5 14.500l-5 5" />);
export const ContactsIcon = icon(
  <>
    <circle cx="12" cy="9" r="3.5" />
    <path d="M5 20c.6-3.6 3.4-5.5 7-5.5s6.4 1.9 7 5.5" />
  </>,
);
export const PictureIcon = icon(
  <>
    <rect x="3.5" y="5" width="17" height="14" rx="2" />
    <path d="m4 16 4.5-4.5 4 4 2.5-2.5 5 5M15 9.5h.01" />
  </>,
);
export const BlockIcon = icon(
  <>
    <circle cx="12" cy="12" r="8" />
    <path d="m6.4 6.4 11.2 11.2" />
  </>,
);
export const TemplateIcon = icon(<path d="M6 3h9l4 4v14H6V3ZM14 3v5h5M9 12h7M9 16h7" />);
export const ImportantIcon = icon(
  <>
    <path d="M12 4v10" strokeWidth={2.4} />
    <path d="M12 19.5h.01" strokeWidth={2.8} />
  </>,
);
export const TagIcon = icon(
  <>
    <path d="M3.5 12.6V4.5a1 1 0 0 1 1-1h8.1a1 1 0 0 1 .7.3l7.4 7.4a1 1 0 0 1 0 1.4l-8.1 8.1a1 1 0 0 1-1.4 0l-7.4-7.4a1 1 0 0 1-.3-.7Z" />
    <circle cx="8.5" cy="8.5" r="1.5" />
  </>,
);
export const FlagIcon = icon(<path d="M5 21V4m0 0h12l-2 4.25L17 12.5H5" />);
export const StarIcon = icon(<path d="m12 4 2.5 5.2 5.5.8-4 4 1 5.6L12 17l-5 2.6 1-5.6-4-4 5.5-.8L12 4Z" />);
export const ClockIcon = icon(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </>,
);
export const CalendarIcon = icon(
  <>
    <rect x="3.5" y="5" width="17" height="15" rx="2.5" />
    <path d="M3.5 10h17M8 3v4M16 3v4" />
  </>,
);
export const DraftIcon = icon(
  <>
    <path d="M7 3h7l4 4v14H7V3Z" />
    <path d="M14 3v4h4" />
  </>,
);
export const SentIcon = icon(
  <>
    <path d="M20 4 3 11l7 3 3 7 7-17Z" />
    <path d="m10 14 4-4" />
  </>,
);
export const ArchiveIcon = icon(
  <>
    <rect x="3" y="4.5" width="18" height="4.5" rx="1" />
    <path d="M5 9v10h14V9M10 13h4" />
  </>,
);
export const SpamIcon = icon(
  <>
    <path d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7L8.5 3Z" />
    <path d="M12 8v5M12 16.2v.1" />
  </>,
);
export const TrashIcon = icon(<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />);
export const PaperclipIcon = icon(
  <path d="M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.8 17.1a1.7 1.7 0 0 1-2.4-2.4L15 7" />,
);
export const SignOutIcon = icon(
  <>
    <path d="M14 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4" />
    <path d="M10 8 6 12l4 4M6 12h9" />
  </>,
);
export const ReplyIcon = icon(<path d="M10 8 5 12l5 4M5 12h9a5 5 0 0 1 5 5v1" />);
export const FolderIcon = icon(<path d="M3 7a1 1 0 0 1 1-1h5l2 2.5h9a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" />);
export const MoveIcon = icon(
  <>
    <path d="M3 7a1 1 0 0 1 1-1h5l2 2.5h9a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" />
    <path d="M9.5 13.5h5M12.5 11l2.5 2.5-2.5 2.5" />
  </>,
);
export const ReadIcon = icon(
  <>
    <path d="M3 9.5 12 4l9 5.500V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.500Z" />
    <path d="m3.5 10 8.5 5 8.5-5" />
  </>,
);
export const MenuIcon = icon(<path d="M4 7h16M4 12h16M4 17h16" />);
export const RotateLeftIcon = icon(<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5" />);
export const RotateRightIcon = icon(<path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5" />);
export const MinusIcon = icon(<path d="M5 12h14" />);
/** Sliders: more ways to narrow a search. */
export const FiltersIcon = icon(<path d="M4 7h9M17 7h3M4 17h3M11 17h9M13 4.5v5M7 14.5v5" />);
export const MailIcon = icon(
  <>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m3.5 7 8.5 6 8.5-6" />
  </>,
);
export const CopyIcon = icon(
  <>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1" />
  </>,
);
export const AddPersonIcon = icon(
  <>
    <circle cx="9" cy="8" r="3.5" />
    <path d="M2.5 20a6.5 6.5 0 0 1 13 0M19 8v6M16 11h6" />
  </>,
);
export const PersonCheckIcon = icon(
  <>
    <circle cx="9" cy="8" r="3.5" />
    <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 11.5l2 2 4-4" />
  </>,
);
export const OpenIcon = icon(<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />);
/** A pen over a sheet: writing a new message. */
export const ComposeIcon = icon(
  <>
    <path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" />
    <path d="M18.4 2.6a2 2 0 0 1 2.9 2.9L12 14.8l-4 1 1-4 9.4-9.2Z" />
  </>,
);
export const PencilIcon = icon(<path d="M4 20h4L19 9l-4-4L4 16v4Z" />);
/** Signing in again: two arrows going round. */
export const RefreshIcon = icon(<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4" />);
// A cog with solid teeth and a hub, so it cannot be mistaken for the sun used by the theme switch.
export const SettingsIcon = icon(
  <>
    <path d="M10.28 5.11L10.66 2.49L13.34 2.49L13.72 5.11A7.1 7.1 0 0 1 15.66 5.91L17.78 4.33L19.67 6.22L18.09 8.34A7.1 7.1 0 0 1 18.89 10.28L21.51 10.66L21.51 13.34L18.89 13.72A7.1 7.1 0 0 1 18.09 15.66L19.67 17.78L17.78 19.67L15.66 18.09A7.1 7.1 0 0 1 13.72 18.89L13.34 21.51L10.66 21.51L10.28 18.89A7.1 7.1 0 0 1 8.34 18.09L6.22 19.67L4.33 17.78L5.91 15.66A7.1 7.1 0 0 1 5.11 13.72L2.49 13.34L2.49 10.66L5.11 10.28A7.1 7.1 0 0 1 5.91 8.34L4.33 6.22L6.22 4.33L8.34 5.91A7.1 7.1 0 0 1 10.28 5.11Z" />
    <circle cx="12" cy="12" r="2.9" />
  </>,
);
export const BackIcon = icon(<path d="M19 12H5M11 6l-6 6 6 6" />);
export const ReplyAllIcon = icon(
  <>
    <path d="M12 8 7 12l5 4M7 12h8a5 5 0 0 1 5 5v1" />
    <path d="M7 8 2 12l5 4" />
  </>,
);
export const ForwardIcon = icon(<path d="m14 8 5 4-5 4M19 12h-9a5 5 0 0 0-5 5v1" />);
export const UnreadIcon = icon(
  <>
    <path d="M20 12.5V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h8.5" />
    <path d="m3.5 8.5 8 5 3.5-2.2" />
    <circle cx="19" cy="6" r="2.5" />
  </>,
);
export const SparkleIcon = icon(<path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9L12 3.5ZM18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2Z" />);
export const CheckIcon = icon(<path d="m5 12.5 4.5 4.5L19 7.5" />);
export const TranslateIcon = icon(<path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6" />);
export const LockIcon = icon(
  <>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
  </>,
);
export const ShieldIcon = icon(<path d="M12 3 5 6v6c0 4.2 2.8 7.4 7 9 4.2-1.6 7-4.8 7-9V6l-7-3Z" />);
export const CloseIcon = icon(<path d="M6 6l12 12M18 6 6 18" />);
export const ChevronDownIcon = icon(<path d="m6 9 6 6 6-6" />);
export const ChevronUpIcon = icon(<path d="m6 15 6-6 6 6" />);
export const PlusIcon = icon(<path d="M12 5v14M5 12h14" />);
export const SunIcon = icon(
  <>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
  </>,
);
export const MoonIcon = icon(<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />);
export const MoreIcon = icon(
  <>
    <circle cx="5" cy="12" r="1.2" fill="currentColor" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" />
    <circle cx="19" cy="12" r="1.2" fill="currentColor" />
  </>,
);
export const PrintIcon = icon(<path d="M7 9V4h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2M7 14h10v6H7z" />);
export const DownloadIcon = icon(<path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" />);
export const CodeIcon = icon(<path d="m9 8-4 4 4 4m6-8 4 4-4 4" />);
export const AlignLeftIcon = icon(<path d="M4 6h16M4 10h10M4 14h16M4 18h10" />);
export const AlignCenterIcon = icon(<path d="M4 6h16M7 10h10M4 14h16M7 18h10" />);
export const AlignRightIcon = icon(<path d="M4 6h16M10 10h10M4 14h16M10 18h10" />);
export const TableIcon = icon(<path d="M4 5h16v14H4zM4 10h16M4 15h16M10 5v14M15 5v14" />);
export const TextColorIcon = icon(<path d="m7 15 5-11 5 11M8.8 11h6.4M5 20h14" />);
export const HighlightIcon = icon(<path d="m9 11 6-6 4 4-6 6M9 11l-3 3 4 4 3-3M9 11l4 4M4 20h7" />);
export const ExpandIcon = icon(<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />);
export const ShrinkIcon = icon(<path d="M4 14h6v6M20 10h-6V4M10 14l-7 7M14 10l7-7" />);
export const BellIcon = icon(<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16ZM10 20.5h4" />);
/** An @: where someone named the reader. */
export const AtIcon = icon(<path d="M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1" />);
/** The bell of BellIcon, whole, struck through: the bell is cut away only along the stroke, so nothing else looks covered. */
export function MuteIcon({ size = 16, ...props }: IconProps) {
  const cut = 'mute-cut-' + useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      <mask id={cut} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
        <rect width="24" height="24" fill="#fff" stroke="none" />
        <path d="M4 4l16 16" stroke="#000" strokeWidth={4.4} />
      </mask>
      <path mask={`url(#${cut})`} d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16ZM10 20.5h4" />
      <path d="M4 4l16 16" />
    </svg>
  );
}
export const NoteIcon = icon(<path d="M5 4h14v11l-5 5H5V4ZM14 20v-5h5M8.5 9h7M8.5 12.5h4" />);
export const HomeIcon = icon(<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1v-8Z" />);
export const MergeIcon = icon(<path d="M6 4v4a4 4 0 0 0 4 4h4a4 4 0 0 1 4 4v4M18 4v4a4 4 0 0 1-4 4M15 17l3 3 3-3" />);
export const SplitIcon = icon(<path d="M12 20v-6M12 14 6 8M12 14l6-6M6 4v4h4M18 4v4h-4" />);
export const PinIcon = icon(
  <>
    <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z" />
    <circle cx="12" cy="10" r="2.3" />
  </>,
);
export const VideoIcon = icon(
  <>
    <rect x="3" y="6.5" width="12.5" height="11" rx="2.5" />
    <path d="m15.5 10.5 5-3v9l-5-3" />
  </>,
);
export const RepeatIcon = icon(<path d="M4 11V9.5A3.5 3.5 0 0 1 7.5 6H19l-3-3M20 13v1.5a3.5 3.5 0 0 1-3.5 3.5H5l3 3" />);
export const PhoneIcon = icon(<path d="M6.5 3.5h3l1.5 4-2 1.5a11 11 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2 2A16 16 0 0 1 4.5 5.5a2 2 0 0 1 2-2Z" />);
export const WriteSparkleIcon = icon(
  <>
    <path d="M4 20l1-4 10-10 3 3-10 10-4 1Z" />
    <path d="M13 8l3 3" />
    <path d="M19 2.5v3M17.5 4h3" />
  </>,
);
