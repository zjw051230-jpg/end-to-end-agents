import React from "react";

function Icon({ children, size = 18, className }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

export const BrandEmblemIcon = (props) => <Icon {...props}><path d="M12 3.5 19 7.6v8.8l-7 4.1-7-4.1V7.6l7-4.1Z"/><circle cx="12" cy="12" r="2.2"/><path d="m7.2 8.7 2.9 1.8m4 0 2.7-1.8m-7.6 5.1-2.1 1.3m8.1-1.3 2 1.2"/></Icon>;
export const TasksIcon = (props) => <Icon {...props}><path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 .8.8L6 5m-2.5 7 .8.8L6 11m-2.5 7 .8.8L6 17"/></Icon>;
export const EvalIcon = (props) => <Icon {...props}><path d="M4 19V5m0 14h16"/><path d="m7 15 3-4 3 2 5-6"/></Icon>;
export const PlusIcon = (props) => <Icon {...props}><path d="M12 5v14M5 12h14"/></Icon>;
export const SettingsSlidersIcon = (props) => <Icon {...props}><path d="M4 7h8m4 0h4M4 17h3m4 0h9"/><circle cx="14" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></Icon>;
export const MicIcon = (props) => <Icon {...props}><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3m-3 0h6"/></Icon>;
export const ArrowUpIcon = (props) => <Icon {...props}><path d="M12 19V5m-6 6 6-6 6 6"/></Icon>;
export const ArrowRightIcon = (props) => <Icon {...props}><path d="M5 12h14m-6-6 6 6-6 6"/></Icon>;
export const StopSquareIcon = (props) => <Icon {...props}><rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 9h6v6H9z"/></Icon>;
export const SearchIcon = (props) => <Icon {...props}><circle cx="10.8" cy="10.8" r="6.3"/><path d="m15.5 15.5 4 4"/></Icon>;
export const FlagIcon = (props) => <Icon {...props}><path d="M5 21V4m0 1h12l-2 4 2 4H5"/></Icon>;
export const ListSortIcon = (props) => <Icon {...props}><path d="M4 6h10M4 12h7M4 18h4m9-10 2-2 2 2m-2-2v12"/></Icon>;
export const ArchiveStatsIcon = (props) => <Icon {...props}><path d="M4 5h16v4H4zM6 9v10h12V9m-8 4h4"/><path d="M16 15v4m-2-2 2 2 2-2"/></Icon>;
export const FolderCodeIcon = (props) => <Icon {...props}><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/><path d="m10 11-2 2 2 2m4-4 2 2-2 2"/></Icon>;
export const FileEditIcon = (props) => <Icon {...props}><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6"/><path d="M13 3v6h6M13 3l6 6m-5 9 5-5 2 2-5 5-3 1 1-3Z"/></Icon>;
export const CheckCircleIcon = (props) => <Icon {...props}><circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16.5 9"/></Icon>;
export const AlertCircleIcon = (props) => <Icon {...props}><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/></Icon>;
export const ClockTraceIcon = (props) => <Icon {...props}><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2M5 4 3.5 5.5"/></Icon>;
export const DiffCompareIcon = (props) => <Icon {...props}><path d="M7 4v16m10-16v16M4 8h6m4 8h6"/><path d="m8 6 2 2-2 2m8 0-2 2 2 2"/></Icon>;
export const ChevronRightIcon = (props) => <Icon {...props}><path d="m9 5 7 7-7 7"/></Icon>;
export const ChevronLeftIcon = (props) => <Icon {...props}><path d="m15 5-7 7 7 7"/></Icon>;
export const CloseIcon = (props) => <Icon {...props}><path d="m6 6 12 12M18 6 6 18"/></Icon>;
export const UserAvatarIcon = (props) => <Icon {...props}><circle cx="12" cy="8" r="3.2"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/></Icon>;
