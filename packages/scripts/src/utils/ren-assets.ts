import assets from '../config/ren-assets.json';

/**
 * OCS Ren 资源地址
 *
 * 背景：原版 OCS / OCS Plus 的字体特征表、通知与图标都托管在 cdn.ocsjs.com。
 * 个人版把这些资源自托管到本仓库 main 分支的 public/ 目录（raw.githubusercontent.com，
 * 已验证返回 Access-Control-Allow-Origin: * 且支持 If-None-Match 的 304），
 * 上游 CDN 只作为回退源，避免上游停服后字体解密与通知失效。
 *
 * 注意：GitHub Release 附件不返回 CORS 头，不能作为页面 fetch 的自托管源，
 * 因此统一使用分支 raw 地址。
 *
 * 路径约定：config/ren-assets.json 里每个资源的 self 相对仓库 public/ 目录，
 * upstream 相对 cdn.ocsjs.com 根路径；两者分开写，因为自托管是扁平目录，
 * 上游是带子目录的路径。
 */

/** 资源地址清单（来自 config/ren-assets.json） */
export const REN_ASSETS = assets;

/** 自托管资源基础地址 */
export const SELF_HOSTED_BASE = assets.selfHostedBase;

/** 上游 CDN 基础地址（回退源） */
export const UPSTREAM_BASE = assets.upstreamBase;

/** 拼接自托管地址 */
export function selfHostedUrl(path: string): string {
	return SELF_HOSTED_BASE + '/' + path.replace(/^\/+/, '');
}

/** 拼接上游地址 */
export function upstreamUrl(path: string): string {
	return UPSTREAM_BASE + '/' + path.replace(/^\/+/, '');
}

/** 字体特征表地址：[自托管, 上游] */
export function fontRefTableUrls(platform: keyof typeof assets.fontRefTable): [string, string] {
	const entry = assets.fontRefTable[platform];
	return [selfHostedUrl(entry.self), upstreamUrl(entry.upstream)];
}

/** 在线通知地址：[自托管, 上游] */
export function noticeUrls(): [string, string] {
	return [selfHostedUrl(assets.notices.self), upstreamUrl(assets.notices.upstream)];
}

/** 脚本图标地址（仅自托管；图标加载失败不影响功能） */
export function iconUrl(): string {
	return selfHostedUrl(assets.icon.self);
}

/** 弹窗被拦截时的引导动图（仅上游；约 4.8MB，走 raw 过慢，不自托管） */
export function popupBlockedGuideUrl(): string {
	return upstreamUrl(assets.popupBlockedGuide.upstream);
}
