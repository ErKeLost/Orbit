import { lazy } from "react";

// Both desktop and mobile render these surfaces. A static import in either
// shell would put the page and its dependencies back on the chat startup path.
export const SettingsView = lazy(() => import("../settings/SettingsView").then(m => ({ default: m.SettingsView })));
export const InboxView = lazy(() => import("../inbox/InboxView").then(m => ({ default: m.InboxView })));
export const SearchView = lazy(() => import("../search/SearchView").then(m => ({ default: m.SearchView })));
export const AutomationsView = lazy(() => import("../automations/AutomationsView").then(m => ({ default: m.AutomationsView })));
export const DingtalkView = lazy(() => import("../dingtalk/DingtalkView").then(m => ({ default: m.DingtalkView })));
export const DouyinView = lazy(() => import("../douyin/DouyinView").then(m => ({ default: m.DouyinView })));
export const FileView = lazy(() => import("./files/FileView").then(m => ({ default: m.FileView })));
export const VoicePage = lazy(() => import("../voice/ui/VoicePage").then(m => ({ default: m.VoicePage })));
export const DesktopCompanionPage = lazy(() => import("../desktop-companion/DesktopCompanionPage").then(m => ({ default: m.DesktopCompanionPage })));
