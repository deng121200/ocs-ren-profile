/** global Ext videojs getTeacherAjax jobs */

import {
	OCSWorker,
	$,
	StringUtils,
	createDefaultQuestionResolver,
	resolveJudgement,
	DefaultWork,
	splitAnswer,
	domSearch,
	domSearchAll,
	SearchInformation,
	enableSingleQuestionRetry,
	waitForWorkerActive,
	WorkContext,
	QuestionTypes,
	getOrderByChar,
	defaultAnswerWrapperHandler,
	AnswerWrapperHandlerConfig,
	AnswererWrapper
} from '@ocsjs/core';
import { createCXQuestionRetryAdapter } from '../utils/cx-question-retry';
import { inspectAIWorkConfiguration } from '../utils/ai-work-status';
import { matchBankSelections } from '../utils/bank-fallback';
import { extractCxAIContent } from '../utils/ai-cx-mathjax';
import { readCXQuestionTypeCode } from '../utils/cx-question-type';
import { crackFont, collectChars, decryptElements, extractFontFromStyle, loadRefTable } from '../utils/font-decrypt';
import { fontRefTableUrls } from '../utils/ren-assets';
import { $modal, h, $store, MessageElement, Project, Script, $qs, $gm, $qsa, $ui, cors, $message } from 'easy-us';

import { CommonEvents, CommonProject } from './common';
import { workNotes, volume, playbackRate, dropdownStyle } from '../utils/configs';
import {
	answerWrapperEmptyWarning,
	commonWork,
	createCommonAnswerer,
	buildAnswererEnv,
	extractTextWithImages,
	removeRedundantWords,
	simplifyWorkResult,
	updateDynamicResult
} from '../utils/work';
import { $console, BackgroundProject } from './background';
import { $msgwc, CommonWorkOptions, playMedia } from '../utils';
import { createSteps, loadingSpinSvg, isPopupBlocked, retryOpenWindow, showPopupBlockedGuide } from '../utils/ui';
import { waitForElement, waitForMedia } from '../utils/study';

/**
 * 超星 font-cxsecret 解密用的参考特征表（FRB2 位打包格式，wght 350/400 字重特征）。
 * 由官方 Source Han Sans Normal 字重离线生成（生成脚本见 .codebuddy/font_analysis/），
 * 与平台加密方式无关，无需随超星改字体而更新。
 *
 * 地址顺序：自托管（OCS Ren 仓库 public/）优先，上游 CDN 回退。
 */
const [CX_SECRET_REF_TABLE_URL, CX_SECRET_REF_TABLE_FALLBACK_URL] = fontRefTableUrls('cx');

const HIGHT_PLAYBACK_RATE_WARNS = [
	'⚠️高倍速、夜间、白天大量运行 等情况\n可能导致学习记录清空/回退',
	'⚠️超星后台可以看到学习时长，请谨慎设置',
	'⚠️如已清空/回退，请降低倍速至1倍'
];

// @ts-ignore
let top: Window = globalThis.top;

try {
	// @ts-ignore 任务点
	top.jobs = top.jobs || [];

	// @ts-ignore 当前视频
	top.currentMedia = top.currentMedia || undefined;

	// 加 try 是因为跨域面板无法操作
} catch {}

const state = {
	study: {
		videojs: Object.create({}),
		hacked: false,
		answererWrapperUnsetMessage: undefined as MessageElement | undefined,
		playbackRateWarningListenerId: 0
	},
	jfk: {
		current_win: null as Window | null,
		/** 弹窗被浏览器拦截时的重试函数（必须在真实用户点击事件中调用才能绕过拦截） */
		retry_open: undefined as (() => void) | undefined,
		/** 是否已调度 3 秒后的自动学习（防止多个 goNext 并发执行） */
		auto_next_pending: false
	}
};

type VideoQuizStrategy = 'random' | 'ignore' | 'normal';

type Attachment = {
	/** 只有当 module 为 音视频（并且已经播放完成）时才会有这个属性 */
	isPassed: boolean | undefined;
	/** 是否为任务点（音视频播放完成后此属性不存在） */
	job: boolean | undefined;
	/** 这里注意，如果当前章节测试不是任务点，则没有 jobid 或者未空字符串 */
	jobid?: string;
	property: {
		mid: string;
		/** 任务点id，固定存在 */
		_jobid: string;
		module: 'insertbook' | 'insertdoc' | 'insertflash' | 'work' | 'insertaudio' | 'insertvideo';
		name?: string;
		author?: string;
		bookname?: string;
		publisher?: string;
		title?: string;
	};
};

type Job = {
	mid: string;
	attachment: Attachment;
	func: { (): Promise<void> } | undefined;
};

export const CXProject = Project.create({
	name: '超星学习通',
	domains: [
		'chaoxing.com',
		'edu.cn',
		'org.cn',
		// 学银在线
		'xueyinonline.com',
		/** 其他域名 */
		'hnsyu.net',
		'qutjxjy.cn',
		'ynny.cn',
		'hnvist.cn',
		'fjlecb.cn',
		'gdhkmooc.com',
		'cugbonline.cn',
		'zjelib.cn',
		'cqrspx.cn',
		'neauce.com',
		'zhihui-yun.com',
		'cqie.cn',
		'ccqmxx.com',
		'ccqmxx.cn',
		'jxgmxy.com',
		'jnzyjsxy.cn',
		'smjyxy.cn',
		// 超星学习通PPT，2025下半年更新的PTT图书新域名
		'sslibrary.com',
		// 26年新增官方域名
		'xuexi365.com',
		'xatzy.cn',
		// 26 年底新域名
		'xuexitong.com'
	],
	scripts: {
		/**
		 * 创建超星独立脚本防止污染其他脚本环境
		 */
		env: new Script({
			name: '环境准备脚本',
			matches: [['所有页面', /.*/]],
			hideInPanel: true,
			onstart() {
				/**
				 * 于 4.9.20 后更新，出现顶层套壳页面跨域 :
				 * top : zjelib.cn <body>
				 * iframe : mooc1.xxx.zjelib.cn/.../mycourse/studentstudy/...  <iframe src=....>
				 * 导致top指向zjelib跨域无法访问，所以这里尝试寻找真正的top窗口对象，只有域名中包含 /mycourse/studentstudy 才是可操作的 top
				 */
				try {
					let _self = self;
					let _try_count = 10;
					while (_self.parent !== undefined && _try_count > 0) {
						if (_self.location.href.includes('/mycourse/studentstudy')) {
							top = _self;
							console.log('[ocsjs] top change to ' + top.location.href);
							break;
						} else {
							_try_count--;
							// @ts-ignore
							_self = _self.parent;
						}
					}
				} catch (e) {
					console.warn('[ocsjs] fail of find top');
					console.warn(e);
					// @ts-ignore
					top = globalThis.top;
				}
			}
		}),
		guide: new Script({
			name: '💡 使用提示',
			matches: [
				['首页', 'https://www.chaoxing.com'],
				['旧版个人首页', 'chaoxing.com/space/index'],
				['新版个人首页', 'chaoxing.com/base'],
				['学习页面', 'chaoxing.com/mycourse'],
				['新版学习页面', 'chaoxing.com/mooc2-ans/mycourse']
			],
			namespace: 'cx.guide',
			configs: {
				notes: {
					defaultValue: createSteps(['登录网课平台', '进入任意视频、作业/考试界面', '等待脚本自动运行']).outerHTML
				}
			},
			oncomplete() {
				if (['mycourse/studentstudy'].some((path) => location.href.includes(path))) {
					$message.success('已进入学习页面，请等待自动运行...');
					return;
				}
				if (self !== top) return;
				$message.info('请手动进入视频、作业、考试页面，脚本会自动运行。');
			},
			onrender({ panel }) {
				// 仅在油猴环境中显示设置跳转按钮（桌面软件等环境的脚本设置在其他平台/界面中显示）
				if ($gm.isInGMContext()) {
					/** 跳转到指定脚本面板 */
					const gotoPanel = (scriptKey: 'study' | 'work') => {
						const target = CXProject.scripts[scriptKey];
						// projectName 仅在面板渲染过时才被框架赋值，首次跳转需要手动补齐，
						// 否则 pin 会退化为按 namespace 匹配，可能选中到被隐藏的脚本面板
						target.projectName = CXProject.name;
						BackgroundProject.scripts.render.methods.pin(target);
					};
					panel.body.replaceChildren(
						h('hr'),
						$ui.button('👉 前往学习设置', {}, (btn) => {
							btn.style.marginRight = '12px';
							btn.onclick = () => gotoPanel('study');
						}),
						$ui.button('👉 前往作业设置', {}, (btn) => {
							btn.onclick = () => gotoPanel('work');
						})
					);
				}
			}
		}),
		study: new Script({
			name: '🖥️ 课程学习',
			namespace: 'cx.new.study',
			matches: [
				['任务点页面', '/knowledge/cards'],
				['阅读任务点', '/readsvr/book/mooc']
				// 旧版浏览器好像不能识别二级 iframe ， 所以不能使用 'work/doHomeWorkNew' 以及其他二级 iframe 来触发路由
			],
			configs: {
				notes: {
					defaultValue: $ui.notes([
						['任务点不是顺序执行，如果某一个任务没有动', '请查看是否有其他任务正在学习，耐心等待即可。'],
						'闯关模式请注意题库如果没完成，需要自己完成才能解锁章节。',
						'请勿凌晨刷课，部分学校课程可能会清空进度。',
						['⚠️目前超星倍速风控严重，如果高倍速', '被平台清空进度，请调到1-2倍速学习！']
					]).outerHTML
				},
				playbackRate: { ...playbackRate, attrs: { title: HIGHT_PLAYBACK_RATE_WARNS.join('\n') } },
				volume: volume,
				videoQuizStrategy: {
					label: '视频内题目',
					tag: 'select',
					options: [
						['random', '随机答题'],
						['ignore', '忽略'],
						['normal', '自动答题（实验性）']
					],
					attrs: {
						title: [
							'- 随机答题：默认，大部分用户不需要理会视频题目，正常播放视频完成后会自动跳转',
							'- 自动答题：（实验性）通过全局题库匹配视频内弹题，未匹配或题型不支持时尝试随机答题。当前此功能可能不稳定，如遇到弹题卡住或视频无法继续播放，请切换为随机答题或忽略并手动作答'
						].join('\n')
					},
					defaultValue: 'random' as VideoQuizStrategy
				},
				mode: {
					label: '跳转模式',
					tag: 'select',
					options: [
						['next', '完成后跳转下一节', '完成小节后，自动点击下一节按钮'],
						['job', '智能模式', '自动寻找任务点完成'],
						['manually', '完成后暂停，等待手动跳转', '适用于自己手动运行']
					],
					defaultValue: 'job' as 'next' | 'job' | 'manually'
				},
				restudy: {
					label: '复习模式',
					attrs: { title: '已经完成的视频继续学习', type: 'checkbox' },
					defaultValue: false
				},
				enables: {
					...dropdownStyle,
					label: '高级设置',
					attrs: { type: 'checkbox' },
					defaultValue: false
				},
				autoJumpToUnFinishJob: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '自动前往首个任务点',
					attrs: {
						type: 'checkbox',
						title:
							'进入学习界面后自动前往未完成的任务点，如果关闭则从当前任务点往下学习 （积分课、智慧课程等课程 建议关闭）'
					},
					defaultValue: true
				},
				forceLearn: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '强制学习',
					attrs: {
						title: '视频一般分为：非任务点、任务点、和已完成任务点，当遇到“非任务点”时需要开启此选项才会进行学习',
						type: 'checkbox'
					},
					defaultValue: false
				},
				backToFirstWhenFinish: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '完成全部后重新学习',
					attrs: {
						type: 'checkbox',
						title: '当章节已经学习完成至最后一章时，跳转到第一个章节重新开始学习。'
					},
					defaultValue: false
				},
				showTextareaWhenEdit: {
					elementClassName: 'config-details',
					label: '编辑时显示自定义编辑框',
					showIf: 'cx.new.study.enables',
					attrs: {
						type: 'checkbox',
						title:
							'超星默认禁止在编辑框中复制粘贴，开启此选项可以在文本框编辑时生成一个自定义编辑框进行编辑，脚本会将内容同步到编辑框中。'
					},
					defaultValue: true
				},
				notifyWhenHasFaceRecognition: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '出现人脸识别时通知我',
					attrs: {
						type: 'checkbox'
					},
					defaultValue: true
				},
				/**
				 *
				 * 开启的任务点
				 *
				 * media : 音视频
				 * ppt : 文档和书籍翻阅
				 * test : 章节测试
				 * read : 阅读
				 * live : 直播课
				 *
				 */
				enableMedia: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '视频/音频自动播放',
					attrs: { type: 'checkbox', title: '开启：音频和视频的自动播放' },
					defaultValue: true
				},
				enablePPT: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: 'PPT/书籍自动完成',
					attrs: { type: 'checkbox', title: '开启：PPT/书籍自动翻阅' },
					defaultValue: true
				},
				enableChapterTest: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '章节测试自动答题',
					attrs: { type: 'checkbox', title: '开启：章节测试自动答题' },
					defaultValue: true
				},
				enableHyperlink: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '链接任务自动完成',
					attrs: { type: 'checkbox', title: '开启：链接任务自动完成' },
					defaultValue: true
				},
				jobSearchTimeOut: {
					elementClassName: 'config-details',
					showIf: 'cx.new.study.enables',
					label: '任务加载等待时长',
					attrs: {
						type: 'number',
						title: '（单位：秒）， 不填写默认智能判断、如果网络较慢可自定义等待时长，例如30s/60s',
						placeholder: '根据任务数量智能判断'
					},
					defaultValue: undefined as undefined | number
				}
			},
			onrender({ panel }) {
				if (!CommonProject.scripts.settings.methods.getWorkOptions().answererWrappers.length) {
					answerWrapperEmptyWarning(10);
				}

				// 高倍速警告
				this.offConfigChange(state.study.playbackRateWarningListenerId);
				state.study.playbackRateWarningListenerId =
					this.onConfigChange('playbackRate', (playbackRate) => {
						if (playbackRate > 1) {
							$modal.alert({
								title: '⚠️高倍速警告 （倍速 > 1）',
								content: $ui.notes(HIGHT_PLAYBACK_RATE_WARNS),
								maskCloseable: false,
								confirmButtonText: '我已知晓风险'
							});
						}
					}) || 0;
			},
			// 这里不使用 oncompelete ，如果某个资源一直在加载中，就会导致 oncomplete 一直无法触发，导致脚本无法运行，所以改为 onactive 只要匹配上就会触发
			async onactive() {
				/** iframe 跨域问题， 必须在 iframe 中执行 ， 所以脱离学习脚本运行。 */
				if (/\/readsvr\/book\/mooc/.test(location.href)) {
					// 26年上半学期新阅读任务点，计时翻页，达到一定时间才能翻下一页，这里等待时间然后执行翻页完成任务。
					if ($qs('#reader')) {
						// @ts-ignore
						require(['reader'], (_reader) => {
							waitForElement('.readerPager').then(() => {
								setTimeout(async () => {
									const jumper = $qs<HTMLSelectElement>('#pagejump');
									if (_reader?.goPage && jumper) {
										// 等待时间
										const timing = parseInt(new URL(location.href).searchParams.get('timing')?.toString() || '60') + 3;
										console.log(timing);
										await $.sleep(timing * 1000);
										/**
											 *  1:书名页
												2:版权页
												3:前言页
												4:目录页
												5:正文275页
												7:封底页
											*/
										jumper.value = '5';
										jumper.dispatchEvent(new Event('change'));
										console.log('已跳转正文页');
										await $.sleep(timing * 1000);
										jumper.value = '7';
										jumper.dispatchEvent(new Event('change'));
										console.log('已跳转封底页');
										await $.sleep(timing * 1000);
										$qsa('.readerPager')
											.filter((el) => el.style.zIndex === '101')[0]
											.click();
										console.log('阅读完成');
									}
								}, 3000);
							});
						});
					}
					// 普通阅读任务点，id 是 #ReadWeb
					else {
						$console.log('正在完成书籍/PPT...');
						setTimeout(() => {
							// @ts-ignore
							// eslint-disable-next-line no-undef
							readweb.goto(epage);
						}, 5000);
					}
					return;
				}

				// 主要处理
				if (/\/knowledge\/cards/.test(location.href)) {
					const updateMediaState = () => {
						// @ts-ignore
						if (top.currentMedia) {
							const rate = parseFloat(this.cfg.playbackRate.toString());
							// 倍速设置：仅当开启自动答题、视频受限且超过 2 倍速时跳过，
							// 避免被平台判定为拖动进度导致进度重置（2 倍速及以下安全）
							if (
								rate <= 2 ||
								this.cfg.videoQuizStrategy !== 'normal' ||
								// @ts-ignore
								!hasVideoSeekRestriction(top.currentMedia.ownerDocument as Document)
							) {
								// @ts-ignore
								top.currentMedia.playbackRate = rate;
							}
							// @ts-ignore 音量设置
							top.currentMedia.volume = this.cfg.volume;
						}
					};

					this.onConfigChange('playbackRate', updateMediaState);
					this.onConfigChange('volume', updateMediaState);

					await study({
						...this.cfg,
						playbackRate: parseFloat(this.cfg.playbackRate.toString())
					});
				}
			}
		}),
		work: new Script({
			name: '✍️ 作业考试脚本',
			matches: [
				['作业页面', '/mooc2/work/dowork'],
				['考试整卷预览页面', '/mooc2/exam/preview'],
				['作业完成界面', '/work/view']
			],
			namespace: 'cx.new.work',
			configs: { notes: workNotes },
			async oncomplete() {
				if (location.href.includes('/work/view')) {
					return $message.success({ content: '当前作业已完成，脚本将不再运行。', duration: 0 });
				}
				// 先等待字体解密完成，否则第一题会以密文搜题导致乱码
				await ensureCxFontDecrypted();

				// https://mooc1.xuexitong.com/exam-ans/mooc2/exam/webmonitor?courseId
				// 人脸版本不允许执行，只是多了一个嵌套iframe，但是有包含   '/mooc2/exam/preview' ，防止双重触发下面考试。
				if (location.pathname.endsWith('/exam/webmonitor')) {
					return;
				}

				const isExam = [/\/exam\/preview/].some((reg) => reg.test(location.pathname));
				commonWork({
					mount_script: this,
					workerProvider: (opts) => workOrExam(isExam ? 'exam' : 'work', { ...opts, preview_mode: true })
				});
			}
		}),
		mobilelearn: new Script({
			name: '✍️ 任务列表',
			matches: [
				['任务列表首页', '/page/active/stuActiveList'],
				// 随堂练习域名一般为 mobilelearn.chaoxing.com
				['随堂练习页面', '/page/quiz/stu/answerQuestion2'],
				['随堂练习页面', 'page/quiz/stu/answerQuestion'],
				['问卷答题', '/page/questionnaire']
			],
			namespace: 'cx.new.mobilelearn',
			configs: { notes: workNotes },
			async oncomplete() {
				if (location.href.includes('/page/quiz/stu/')) {
					await waitForElement('.left-question-list');
					await $.sleep(1000);
					// 先等待字体解密完成，否则第一题会以密文搜题导致乱码
					await ensureCxFontDecrypted();
					CORSUtils.pinWorkPanel();
					commonWork({
						iframe_control: true,
						workerProvider: (opts) => mobilelearn(opts)
					});
					return;
				} else if (location.href.includes('/page/questionnaire')) {
					await waitForElement('.question-list');
					await $.sleep(1000);
					// 先等待字体解密完成，否则第一题会以密文搜题导致乱码
					await ensureCxFontDecrypted();
					CORSUtils.pinWorkPanel();
					commonWork({
						iframe_control: true,
						workerProvider: (opts) => questionnaire(opts)
					});
					return;
				}

				// 子 iframe 移除后无法自动关闭 msg 气泡消息，这里进入任务列表手动触发一次，移除搜题气泡
				CommonEvents.emitWorkerStateChange('close');
			}
		}),
		autoRead: new Script({
			name: '🖥️ 自动阅读',
			matches: [
				['阅读页面', '/ztnodedetailcontroller/visitnodedetail'],
				['课程目录', /chaoxing.com\/course\/\d+\.html/],
				['课程目录', /chaoxing.com\/mooc-ans\/course\/\d+\.html/],
				['积分课阅读课程目录', '/mooc-ans/zt/portal']
			],
			namespace: 'cx.new.auto-read',
			configs: {
				notes: {
					defaultValue: $ui.notes(['点击任意章节开始自动阅读', '阅读任务次日才会统计阅读时长']).outerHTML
				},
				restartAfterFinish: {
					label: '无限阅读',
					attrs: { type: 'checkbox', title: '阅读完成最后一章后从头第一章继续阅读' },
					defaultValue: false
				}
			},
			oncomplete() {
				// 置顶
				BackgroundProject.scripts.render.methods.pin(this);
				$message.info('请手动点击任意章节开始自动阅读');

				// 自动进入章节功能，如果不是阅读页面则自动进入
				if (location.href.includes('/ztnodedetailcontroller/visitnodedetail') === false) {
					startAtFirst();
					return;
				}

				let top = 0;
				const interval = setInterval(() => {
					top += (document.documentElement.scrollHeight - window.innerHeight) / 60;
					window.scrollTo({
						behavior: 'smooth',
						top: top
					});
				}, 1000);

				setTimeout(() => {
					clearInterval(interval);
					// 下一页
					const next = $qs('.nodeItem.r i');
					if (next) {
						next.click();
					} else {
						if (this.cfg.restartAfterFinish) {
							setTimeout(() => startAtFirst(), 3000);
							$message.info({ content: '即将重新从头开始阅读', duration: 10 });
							$console.log('即将重新从头开始阅读');
						} else {
							$message.success({ content: '阅读任务已完成', duration: 0 });
							$console.log('未检测到下一页');
						}
					}
				}, (60 + 3) * 1000);

				// 点击第一个章节
				function startAtFirst() {
					const texts = $qsa('.course_section .chapterText');
					if (texts.length) {
						texts[0].click();
					}
				}
			}
		}),
		/**
		 * 有时候进入课程会默认在，任务页面，会出现任务为空，部分用户会以为没有章节任务，所以添加此脚本
		 */
		pageRedirect: new Script({
			name: '章节页面自动切换脚本',
			matches: [['课程任务页面', 'pageHeader=0']],
			hideInPanel: true,
			async oncomplete() {
				if (top === window) {
					const a = $qs('a[title="章节"]');
					if (a) {
						await $.sleep(1000);
						// 跳转到最新版本的超星
						a.click();
						$message.info({
							content: '已经为您自动切换到章节列表页面，手动进入任意章节即可开始自动学习！'
						});
					}
				}
			}
		}),
		versionRedirect: new Script({
			name: '版本切换脚本',
			matches: [
				['', 'mooc2=0'],
				['', 'mycourse/studentcourse'],
				['', 'work/getAllWork'],
				['', 'work/doHomeWorkNew'],
				['', 'exam/test\\?']
			],
			hideInPanel: true,
			async oncomplete() {
				if (top === window) {
					$message.warn({
						content:
							'OCS网课助手不支持旧版超星, 即将切换到超星新版, 如有其他第三方插件请关闭, 可能有兼容问题导致频繁切换。',
						duration: 0
					});
					// 跳转到最新版本的超星
					await $.sleep(2000);

					// 检测是否有人脸识别
					await waitForFaceRecognition();

					const experience = $qs('.experience');
					if (experience) {
						experience.click();
					} else {
						const newUrl = new URL(window.location.href);
						if (window.location.href.includes('mooc-ans/mycourse/studentstudy')) {
							newUrl.pathname = '/mycourse/studentstudy';
						}
						const params = newUrl.searchParams;
						let changed = false;
						if (params.get('mooc2') !== '1') {
							params.set('mooc2', '1');
							changed = true;
						}

						// 兼容考试切换
						if (params.get('newMooc') !== 'true') {
							params.set('newMooc', 'true');
							changed = true;
						}
						if (changed) window.location.replace(newUrl);
					}
				}
			}
		}),
		examRedirect: new Script({
			name: '考试整卷预览脚本',
			hideInPanel: true,
			matches: [
				['新版考试页面', 'exam-ans/exam/test/reVersionTestStartNew'],
				// 2023/9月 新增
				['新版考试页面2', 'mooc-ans/exam/test/reVersionTestStartNew']
			],
			configs: { notes: workNotes },
			async oncomplete() {
				if ($qs($gm.unsafeWindow.document, '.mark_info')?.textContent?.includes('不允许整卷预览')) {
					$message.warn({
						content: $ui.notes([
							'由于当前考试禁止整卷预览，各题为独立新页面，只能一个个答题',
							'在考完前禁止手动切换题目，否则会导致重复答题！',
							'完成后或者开考前请手动删除搜索结果！',
							'想加快速度请更改通用-全局设置-高级设置-搜题间隔，设置为 1-3 秒即可。'
						]),
						duration: 0
					});
					const isExam = /\/exam\/test/.test(location.href);
					const workOptions = CommonProject.scripts.settings.methods.getWorkOptions();
					BackgroundProject.scripts.render.methods.pin(this);
					// 先等待字体解密完成，否则第一题会以密文搜题导致乱码
					await ensureCxFontDecrypted();
					commonWork({
						mount_script: this,
						// 因为超星是每个题目一个页面，这里加快开始速度，避免等待，默认5秒，这里加快为默认3秒间隔
						start_delay_seconds: workOptions.period,
						workerProvider: (opts) => workOrExam(isExam ? 'exam' : 'work', { ...opts, preview_mode: false, thread: 1 })
					});
					return;
				}
				$message.info({ content: '即将跳转到整卷预览页面进行考试。' });
				setTimeout(() => {
					// 没有 $gm.unsafeWindow.topreview 函数说明为人脸版本考试，人脸版本考试会附带两个 iframe，顶层是一个包含考试链接url的人脸嵌套界面。
					$gm.unsafeWindow.topreview?.();
				}, 3000);
			}
		}),
		rateHack: new Script({
			name: '屏蔽倍速限制',
			hideInPanel: true,
			matches: [['', '/ananas/modules/video/']],
			onstart() {
				rateHack();
			}
		}),
		copyHack: new Script({
			name: '屏蔽复制粘贴限制',
			hideInPanel: true,
			matches: [['所有页面', /.*/]],
			methods() {
				return {
					/** 解除输入框无法复制粘贴 */
					hackEditorPaste() {
						try {
							const instants = $gm.unsafeWindow?.UE?.instants || [];
							for (const key in instants) {
								const ue = instants[key];

								/**
								 * 新建一个文本框给用户编辑，然后同步到超星编辑器，防止http下浏览器无法读取剪贴板
								 */

								// eslint-disable-next-line no-proto
								if (ue?.textarea) {
									ue.body.addEventListener('click', async () => {
										// http 下无法读取剪贴板，通过弹窗让用户输入然后同步到编辑器
										if (CXProject.scripts.study.cfg.showTextareaWhenEdit) {
											const defaultText = ue.body.innerText;
											$modal.prompt({
												content:
													'请在此文本框进行编辑，防止超星无法复制粘贴。(如需关闭请前往设置: 课程学习-编辑时显示自定义编辑框)',
												width: 800,
												inputDefaultValue: defaultText || '',
												modalInputType: 'textarea',
												onConfirm: (val = '') => {
													const paragraph = document.createElement('p');
													paragraph.innerText = val;
													ue.setContent(paragraph.outerHTML);
												}
											});
										}
									});

									if ($gm.unsafeWindow.editorPaste) {
										ue.removeListener('beforepaste', $gm.unsafeWindow.editorPaste);
									}
									if ($gm.unsafeWindow.myEditor_paste) {
										ue.removeListener('beforepaste', $gm.unsafeWindow.myEditor_paste);
									}
								}
							}
						} catch {}
					}
				};
			},
			oncomplete() {
				const hackInterval = setInterval(() => {
					if (typeof $gm.unsafeWindow.UE !== 'undefined') {
						clearInterval(hackInterval);
						this.methods.hackEditorPaste();
						console.log('已解除输入框无法复制粘贴限制');
					}
				}, 500);
			}
		}),
		studyDispatcher: new Script({
			name: '课程学习调度器',
			matches: [['课程学习页面', '/mycourse/studentstudy']],
			namespace: 'cx.new.study-dispatcher',
			hideInPanel: true,
			async oncomplete() {
				let chapters = await CXAnalyses.waitForChapterInfos();

				const params = new URLSearchParams(window.location.href);
				const mooc = params.get('mooc2');
				/** 切换新版 */
				if (mooc === null) {
					params.set('mooc2', '1');
					window.location.replace(decodeURIComponent(params.toString()));
					return;
				}

				// 积分课不执行跳转和滚动
				if (CXProject.scripts.jfk.methods.isJFK(location.href)) {
					CXProject.scripts.jfk.cfg.study_status = 'studying';
					return;
				}

				// 寻找需要运行的任务
				if (CXProject.scripts.study.cfg.autoJumpToUnFinishJob) {
					// 过滤掉已完成的章节
					chapters = chapters.filter((chapter) => chapter.unFinishCount !== 0);

					if (chapters.length === 0) {
						$message.warn({ content: '页面任务点数量为空! 请刷新重试!' });
					} else {
						const params = new URLSearchParams(window.location.href);
						const courseId = params.get('courseId');
						const classId = params.get('clazzid');
						//  进入需要进行的章节，并且当前章节未被选中
						if ($qsa(`.posCatalog_active[id="cur${chapters[0].chapterId}"]`).length === 0) {
							$gm.unsafeWindow.getTeacherAjax(courseId, classId, chapters[0].chapterId);
						}
						await $.sleep(1000);
					}
				}

				// 自动滚动
				await $.sleep(1000);
				CXAnalyses.scrollToActiveChapter();
			}
		}),
		cxSecretFontRecognize: new Script({
			name: '繁体字识别',
			hideInPanel: true,
			matches: [
				['题目页面', 'work/doHomeWorkNew'],
				['考试整卷预览', '/mooc2/exam/preview'],
				['作业', '/mooc2/work/dowork']
			],
			onstart() {
				// 页面加载即预下载特征表到缓存（不等 DOM 渲染），破解时无需等待网络
				loadRefTable(CX_SECRET_REF_TABLE_URL, CX_SECRET_REF_TABLE_FALLBACK_URL).catch(() => undefined);
			},
			async oncomplete() {
				await ensureCxFontDecrypted();
			}
		}),
		// 积分课
		jfk: new Script({
			name: '🖥️ 积分课自动学习',
			matches: [
				['积分课页面', '/plaza/?'],
				['积分课列表界面', '/plaza/knowledge-all'],
				['已完成的积分课界面', 'nodedetailcontroller/visitnodedetail']
			],
			namespace: 'cx.jfk.study',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'点击下列任意积分课程，开始自动学习',
						['可切换到 “必学” 分类然后刷新界面', '即可自动学 "必学" 任务']
					]).outerHTML
				},
				// 积分课的课程ID记录，使用该字段可判断课程是否为积分课
				jfk_course_records: {
					defaultValue: [] as string[]
				},
				study_records: {
					defaultValue: {
						index: 0,
						knowledge_filters_id: ''
					}
				},
				study_status: { defaultValue: 'pending' as 'pending' | 'studying' | 'finish' | 'daily_finish' }
			},
			methods() {
				const getCourseList = () => {
					return [
						// 首页推荐积分课
						...$qsa('#recommend-knowledge li.list'),
						// 自选积分课
						...$qsa('#knowledgeList li.list')
					];
				};
				const getCourseName = (element?: HTMLElement) => {
					return element?.querySelector('.book-name')?.textContent || '未知课程';
				};
				const gotoCourse = (element?: HTMLElement) => element?.querySelector<HTMLElement>('.book-name')?.click();
				return {
					isJFK: (url: string) => {
						const search = new URL(url).searchParams;
						const courseId = search.get('courseId') || search.get('courseid') || '';
						return !!courseId && this.cfg.jfk_course_records.includes(courseId.toString());
					},
					getCourseList: getCourseList,
					getCourseName: getCourseName,
					gotoCourse: gotoCourse,
					isFinished: (item: HTMLElement) => !!item.querySelector('.finished'),
					getCurrentCourseName: () =>
						this.methods.getCourseName(this.methods.getCourseList().at(this.cfg.study_records.index)),
					renderCurrentJobName: async () => {
						await waitForElement(() => getCourseList()[0]);
						const curr = getCourseList().at(this.cfg.study_records.index);
						// 弹窗被拦截且当前没有学习窗口时，提供手动重试入口
						const blocked = !!state.jfk.retry_open && !state.jfk.current_win;
						this.panel?.body.replaceChildren(
							h('div', { className: 'card' }, [
								h('hr'),
								state.jfk.current_win ? h('span', { innerHTML: loadingSpinSvg }) : '',
								(state.jfk.current_win ? '正在学习' : '上次在学') + '：',
								h('br'),
								getCourseName(curr),
								...(state.jfk.current_win
									? [
											$ui.button('关闭', {
												style: { marginLeft: '12px' },
												onclick: () => {
													state.jfk.current_win?.close();
													$modal.alert({
														title: '提示',
														content: '学习窗口已关闭，脚本将无法继续自动学习。如需恢复自动学习，请刷新页面后重新运行。'
													});
												}
											})
									  ]
									: [
											...(blocked
												? [
														h('div', {
															style: { color: '#e6a23c', margin: '4px 0px' },
															innerText: '⚠️ 学习窗口被浏览器拦截'
														})
												  ]
												: []),
											blocked
												? $ui.button('重新打开', {
														style: { marginLeft: '12px' },
														onclick: () => state.jfk.retry_open?.()
												  })
												: // 自动学习已接管流程，不再提供 “继续学习” 按钮，防止与 3 秒自动调度并发执行 goNext
												state.jfk.auto_next_pending
												? h('div', {
														style: {
															margin: '8px 0px',
															padding: '4px',
															borderRadius: '4px',
															backgroundColor: '#ecf5ff',
															color: '#409eff',
															fontSize: '12px'
														},
														innerText: '⏳ 3S 后即将开始自动学习，无需手动操作'
												  })
												: h('div', {
														style: {
															margin: '8px 0px',
															padding: '4px',
															color: '#909399',
															fontSize: '12px'
														},
														innerText: '自动学习未在运行，刷新页面可重新开始'
												  })
									  ])
							])
						);
					}
				};
			},
			async onrender() {
				if (location.href.includes('nodedetailcontroller/visitnodedetail')) {
					return;
				}
				this.methods.renderCurrentJobName();
			},
			async oncomplete() {
				// 如果积分课程已完成，则会显示这个url ： https://mooc1-1.chaoxing.com/nodedetailcontroller/visitnodedetail?knowledgeId=xxxx&courseId=xxxx
				if (location.href.includes('nodedetailcontroller/visitnodedetail')) {
					// 直接标记已完成
					CXProject.scripts.jfk.cfg.study_status = 'daily_finish';
					return;
				}

				BackgroundProject.scripts.render.methods.pin(this);
				const courseId = new URL(location.href).searchParams.get('courseId');
				if (courseId) {
					this.cfg.jfk_course_records.push(courseId);
					this.cfg.jfk_course_records = Array.from(new Set(this.cfg.jfk_course_records));
				}

				/**
				 * 判断学习界面是否与上次一致，不一致则为切换分类，重置索引
				 */
				const knowledge_filters_id = $qs<any>('.filter-lists .active')?.value || 'homepage';
				if (knowledge_filters_id !== this.cfg.study_records.knowledge_filters_id) {
					this.cfg.study_records.knowledge_filters_id = knowledge_filters_id;
					this.cfg.study_records.index = 0;
				}

				this.cfg.study_status = 'pending';
				const _open = $gm.unsafeWindow.open;
				/** 通过 unsafeWindow 上的原始 open 打开窗口（站点 hook 的 open 可能已被覆盖） */
				const opener = (...args: any[]) => Reflect.apply(_open, $gm.unsafeWindow, args) as Window | null;
				/** 记录最近一次被拦截的 window.open 参数，用于面板 “重新打开” 按钮手动重试 */
				let blocked_args: any[] | undefined;

				/**
				 * 在真实用户点击事件中重试打开学习窗口。
				 * 真实点击会让浏览器进入用户激活（transient activation）状态，可绕过弹窗拦截。
				 */
				const retryOpen = () => {
					if (!blocked_args) {
						return;
					}
					const win = retryOpenWindow({ openArgs: blocked_args, opener });
					if (win) {
						blocked_args = undefined;
						state.jfk.retry_open = undefined;
						state.jfk.current_win = win;
					}
					this.methods.renderCurrentJobName();
				};

				/** 弹窗被拦截时自动弹出引导弹窗，引导用户允许弹窗或手动重试 */
				const showBlockedModal = () => {
					if (!blocked_args) {
						return;
					}
					showPopupBlockedGuide({
						openArgs: blocked_args,
						opener,
						siteName: 'chaoxing.com',
						confirmText: '重新打开',
						cancelText: '取消自动学习'
					}).then((result) => {
						if (result.action === 'retry-success') {
							blocked_args = undefined;
							state.jfk.retry_open = undefined;
							state.jfk.current_win = result.win;
						} else {
							$msgwc.warn('已取消自动学习，可手动点击课程继续。');
						}
						this.methods.renderCurrentJobName();
					});
				};

				$gm.unsafeWindow.open = (...args: any[]) => {
					// 过滤掉不是积分课的链接
					if (
						['/nodedetailcontroller/visitnodedetail?knowledgeId=', '/mycourse/studentstudy', '/mycourse/transfer'].some(
							(url) => String(args[0]).includes(url)
						) === false
					) {
						return opener(...args);
					}

					// 当日积分已满的情况会触发这个URL，仅为预览课程，无法执行学习
					if (['/nodedetailcontroller/visitnodedetail?knowledgeId='].some((url) => String(args[0]).includes(url))) {
						// 关闭继续学习功能

						return opener(...args);
					}

					this.cfg.study_status = 'pending';
					const win = opener(...args);
					if (isPopupBlocked(win)) {
						// 弹窗被拦截（脚本自动点击不属于用户操作，浏览器无用户激活状态）
						blocked_args = args;
						state.jfk.current_win = null;
						// 面板中提供 “重新打开” 入口（真实用户点击可绕过拦截）
						state.jfk.retry_open = retryOpen;
						showBlockedModal();
					} else {
						blocked_args = undefined;
						state.jfk.retry_open = undefined;
						state.jfk.current_win = win;
					}
					this.methods.renderCurrentJobName();
					return win;
				};

				setInterval(() => {
					const win = state.jfk.current_win;
					if (!win) {
						return;
					}
					let closed = false;
					try {
						// 窗口跨域导航后 closed 属性依然可安全读取
						closed = win.closed;
					} catch {
						// 窗口对象已失效（如 Firefox dead object），视为已关闭
						closed = true;
					}
					if (closed) {
						state.jfk.current_win = null;
						this.methods.renderCurrentJobName();
					}
				}, 300);

				await waitForElement(() => this.methods.getCourseList()[0]);

				const goNext = async () => {
					let next: HTMLElement | undefined;
					const getPageNext = () => {
						const list = this.methods.getCourseList();
						return list.find((item, i) => i > this.cfg.study_records.index && this.methods.isFinished(item) === false);
					};
					// 分类界面
					if (location.href.includes('/knowledge-all')) {
						const FIND_DEEP_COUNT = 10;
						let count = 0;
						const findNextCourse = async (): Promise<HTMLElement | undefined> => {
							if (count >= FIND_DEEP_COUNT) {
								throw new Error('当前寻找任务尝试次数过多、请切换其他分类尝试。');
							}
							const next = getPageNext();
							if (!next) {
								$message.info('正在寻找任务点中...');
								// 下一页
								const arrow = $qsa('.arrow').find((e) => e.innerText.trim() === '下一页');
								if (arrow) {
									count++;
									arrow.click();
									await waitForElement(() => this.methods.getCourseList()[0]);
									await $.sleep(2000);
									return await findNextCourse();
								}
							}
							return next;
						};
						next = await findNextCourse();
					}
					// 首页界面
					else {
						next = getPageNext();
					}

					if (!next) {
						const msg = '当前页面全部积分课已学习完毕！如需继续学习请切换分类，然后刷新界面。';
						$msgwc.success({ content: msg, duration: 0 });
						CommonProject.scripts.settings.methods.notificationBySetting(msg, { duration: 0 });
						return;
					} else {
						$msgwc.info('将自动学习下一个积分课程：' + this.methods.getCourseName(next));
					}
					state.jfk.current_win?.close();
					this.methods.gotoCourse(next);
					return next;
				};

				/**
				 * 调度 3 秒后自动学习下一个未完成积分课。
				 * 重复调度会被忽略（auto_next_pending 标志），防止多个 goNext 并发执行。
				 * @param opts.replaceCurrent 完成事件触发的调度：当前窗口仍打开着，允许替换；
				 *                            页面加载触发的调度：已有学习窗口时跳过
				 */
				const scheduleNext = (opts: { replaceCurrent?: boolean } = {}) => {
					if (state.jfk.auto_next_pending) {
						return;
					}
					state.jfk.auto_next_pending = true;
					this.methods.renderCurrentJobName();
					setTimeout(() => {
						state.jfk.auto_next_pending = false;
						// 已有学习窗口、或上一个会话遗留的学习窗口仍在学习中（配置仍为 studying）时不自动跳转
						if (this.cfg.study_status === 'studying' || (!opts.replaceCurrent && state.jfk.current_win)) {
							this.methods.renderCurrentJobName();
							return;
						}
						goNext()
							.then((result) => {
								this.methods.renderCurrentJobName();
							})
							.catch((err) => $msgwc.error({ content: String(err), duration: 0 }));
					}, 3000);
				};

				this.onConfigChange('study_status', (cur) => {
					if (cur === 'daily_finish') {
						$msgwc.success({ content: '当日学习积分已满，请改日再进行学习。', duration: 0 });
						$modal.alert({ content: '✅ 当日学习积分已满，请改日再进行学习。', maskCloseable: false });
						this.cfg.study_status = 'pending';
					} else if (cur === 'finish') {
						$msgwc.success('积分课已完成：' + this.methods.getCurrentCourseName());
						this.cfg.study_status = 'pending';
						$msgwc.info('三秒后将自动学习下一个积分课程');
						// 刚完成的窗口仍打开着，调度时需允许替换当前窗口
						scheduleNext({ replaceCurrent: true });
					} else if (cur === 'studying') {
						$msgwc.info('正在学习积分课：' + this.methods.getCurrentCourseName());
					}
				});

				/**
				 * 页面加载完成后自动学习下一个未完成积分课。
				 * 该真实窗口的打开同时充当弹窗权限探测：
				 * 若被浏览器拦截，上方 window.open hook 会自动弹出 “允许弹窗” 引导（showPopupBlockedGuide），
				 * 用户允许弹窗或点击 “重新打开” 后即可开始全自动学习。
				 */
				scheduleNext();

				/**
				 * 自动绑定然后记录学习数据
				 */
				const list = this.methods.getCourseList();
				for (let index = 0; index < list.length; index++) {
					const element = list[index];
					const i = index;
					element.addEventListener('click', () => {
						this.cfg.study_records.index = i;
						console.log(element);
					});
				}
			}
		})
	}
});

/** 学习通填空框按文本判分，将独立的数值分数写为 a/b。 */
function formatCompletionAnswer(answer: string): string {
	const text = answer.trim();
	const delimiters = [
		['$$', '$$'],
		['$', '$'],
		['\\(', '\\)'],
		['\\[', '\\]']
	];
	const wrapper = delimiters.find(([open, close]) => text.startsWith(open) && text.endsWith(close));
	const formula = wrapper ? text.slice(wrapper[0].length, -wrapper[1].length).trim() : text;
	const fraction = /^([+-]?)\s*\\[dt]?frac\s*\{\s*([+-]?\d+(?:\.\d+)?)\s*\}\s*\{\s*([+-]?\d+(?:\.\d+)?)\s*\}$/.exec(
		formula
	);
	if (!fraction) return answer;
	const [, sign, numerator, denominator] = fraction;
	if (sign && /^[+-]/.test(numerator)) return answer;
	return sign + numerator + '/' + denominator;
}

function workOrExam(
	type: 'work' | 'exam' = 'work',
	{
		answererWrappers,
		period,
		thread,
		redundanceWordsText,
		answerSeparators,
		preview_mode
	}: CommonWorkOptions & {
		// 整卷预览模式
		preview_mode: boolean;
	}
) {
	$message.info(`开始${type === 'work' ? '作业' : '考试'}`);

	/**
	 * 整卷页面骨架：旧版 `.questionLi` 与新版 `.singleQuesId > .TiMu[data]` 两套并存。
	 * 新版整卷页里旧版选择器命中数为 0（2026-12-15 真机采集），必须按实际结构选骨架。
	 */
	const layout = detectCxExamLayout(document);

	/**
	 * 题目资源等待（移植章节测验的 countQuestionResources / waitForQuestionResources）：
	 * 图片/视频/音频未就绪就开始搜题，图片题与图片连线题拿不到内容。
	 * 整卷 worker 由 commonWork 同步创建，无法在建 worker 前 await，
	 * 因此在搜题前置钩子里等待；超时或失败只告警并继续答题——
	 * 整卷若因单个资源加载失败就整体退出，用户会白白丢掉作答时间。
	 */
	let cxExamResourcesReady: Promise<void> | undefined;
	const waitCxExamResources = async () => {
		if (!cxExamResourcesReady) {
			const timeout = (Number(CommonProject.scripts.settings.cfg.resourceWaitTimeout) || 60) * 1000;
			const count = countQuestionResources(document);
			if (count > 2) {
				$message.info({
					content: `检测到 ${count} 个文件资源，正在等待加载（最长 ${timeout / 1000} 秒）...`,
					duration: 5
				});
			}
			cxExamResourcesReady = waitForQuestionResources(document, timeout).catch((err) => {
				const msg = String(err instanceof Error ? err.message : err) + '，已跳过资源等待并继续答题。';
				$console.warn(msg);
				$message.warn({ content: msg, duration: 0 });
			});
		}
		await cxExamResourcesReady;
	};

	if (preview_mode) {
		CommonProject.scripts.workResults.methods.init({
			questionPositionSyncHandlerType: 'cx'
		});
	}

	// 处理作业和考试题目的方法
	const workOrExamQuestionTitleTransform = (
		titles: (HTMLElement | undefined)[],
		forAI = false
	): { text: string; images: string[] } => {
		// 是否为多个小题的题目
		const is_multiple_question = titles.length > 1;
		const images: string[] = [];
		const optimizationTitle = titles
			.map((el, i) => {
				if (el) {
					const titleCloneEl = el.cloneNode(true) as HTMLElement;
					const childNodes = titleCloneEl.childNodes;
					// 一般多小题题目只有第一个 title 存在题型文本
					if (i === 0) {
						// 删除序号
						childNodes[0]?.remove();
						// 删除题型
						childNodes[0]?.remove();
					}
					// 结构化遍历提取文本与图片 URL（不改造 DOM、不读 innerText）
					const extracted = forAI ? extractCxAIContent(titleCloneEl) : extractTextWithImages(titleCloneEl);
					images.push(...extracted.images);
					return extracted.text;
				}
				return '';
			})
			.join('\n');

		const text = removeRedundantWords(
			forAI
				? optimizationTitle.trim()
				: StringUtils.of(optimizationTitle)
						.nowrap(is_multiple_question ? '\n' : ' ')
						.nospace()
						.toString()
						.trim(),
			redundanceWordsText.split('\n')
		)
			/** 测评题的作答限制不属于题干，残留会污染题库与 AI 匹配 */
			.replace(/最多选\s*\d+\s*项/g, '')
			.trim();
		return { text, images };
	};
	/** 仅供 simplifyWorkResult 等只需文本的调用方使用 */
	const workOrExamQuestionTitleText = (titles: (HTMLElement | undefined)[]) =>
		workOrExamQuestionTitleTransform(titles).text;
	const workOrExamOptions = (elements: any, ctx: WorkContext<any>, forAI: boolean) => {
		const type = getQuestionType(readCXQuestionTypeCode(elements.type as HTMLInputElement[])) || 'unknown';
		/** 测评题是自评问卷，题库/AI 沿用客观题契约：限选 1 项按单选，否则按多选 */
		ctx.type = (type === 'evaluation' ? (getEvaluationSelectLimit(ctx.root) > 1 ? 'multiple' : 'single') : type) as any;
		if (type === 'completion') return '';
		const items = (ctx.elements.options ?? [])
			.filter((option): option is HTMLElement => !!option)
			.map((option) => (forAI ? extractCxAIContent(option) : extractTextWithImages(option)));
		return { text: items.map((item) => item.text).join('\n'), images: items.flatMap((item) => item.images), items };
	};

	const createAnswerer = (
		wrappers: CommonWorkOptions['answererWrappers'],
		forAI: boolean,
		prepare = () => ensureCxFontDecrypted()
	) =>
		createCommonAnswerer({
			// 每次搜题前确保字体解密完成（第一题乱码防护）
			beforeSearch: prepare,
			titleTransform: (elements) => (elements.title ? workOrExamQuestionTitleTransform(elements.title, forAI) : ''),
			optionsTransform: (elements, ctx) => workOrExamOptions(elements, ctx, forAI),
			bankTitleTransform: forAI
				? (elements) => (elements.title ? workOrExamQuestionTitleTransform(elements.title) : '')
				: undefined,
			bankOptionsTransform: forAI ? (elements, ctx) => workOrExamOptions(elements, ctx, false) : undefined,
			bankMatch: (ctx, infos) => {
				const type = String(ctx.type);
				const elements = ctx.elements;
				if (type === 'line') {
					const boxes = elements.lineSelectBox;
					return matchBankSelections(
						infos,
						boxes?.length || 0,
						(answer, index) =>
							!!boxes[index] &&
							$qsa(boxes[index], 'li[data] a').some((option) => option.parentElement?.getAttribute('data') === answer)
					);
				}
				if (type === 'fill' || type === 'reader') {
					const questions = type === 'fill' ? elements.filling : elements.reading;
					return matchBankSelections(
						infos,
						questions?.length || 0,
						(answer, index) =>
							!!questions[index] &&
							$qsa(questions[index], 'span.saveSingleSelect[data]').some(
								(option) => option.getAttribute('data') === answer
							)
					);
				}
			},
			answererWrappers: wrappers,
			period
		});
	const hasAI = answererWrappers.some((wrapper) => wrapper.ai || wrapper.aiEnsemble);
	const hasBank = answererWrappers.some((wrapper) => !wrapper.ai && !wrapper.aiEnsemble);
	const normalAnswerer = createAnswerer(answererWrappers, hasAI);
	const answerQuestion: typeof normalAnswerer = async (elements, ctx) => {
		if (!hasAI || !hasBank) return normalAnswerer(elements, ctx);
		const prepare = () => ensureCxFontDecrypted();
		const preparation = ctx.prepareForRetry && !ctx.forceSearch ? ctx.prepareForRetry(prepare) : prepare();
		const mixedType = getQuestionType(readCXQuestionTypeCode(elements.type as HTMLInputElement[]));
		/** 测评题是自评问卷，题库/AI 沿用客观题契约：限选 1 项按单选，否则按多选 */
		ctx.type = (
			mixedType === 'evaluation'
				? getEvaluationSelectLimit(ctx.root) > 1
					? 'multiple'
					: 'single'
				: mixedType || 'unknown'
		) as any;
		const contexts = answererWrappers.map(() => ({ ...ctx, prepareForRetry: undefined }));
		const pending = answererWrappers.map((wrapper, index) =>
			createAnswerer([wrapper], !!(wrapper.ai || wrapper.aiEnsemble), () => preparation)(elements, contexts[index])
		);
		ctx.searchDeadline = Math.max(ctx.searchDeadline || 0, ...contexts.map((context) => context.searchDeadline || 0));
		return (await Promise.all(pending)).flat();
	};

	// 这里跟章节测试的连线题不一样，章节测试是新版连线题
	/** 新建答题器 */
	const worker = new OCSWorker({
		/**
		 * 新版整卷用元素数组：非预览模式（禁止整卷预览的逐题页）会在答题过程中切换题目，
		 * worker 每次 doWork 重新读取数组，页面重渲染后仍能取到当前题目。
		 */
		root: layout === 'modern' ? getCxExamRoots(document, layout) : '.questionLi',
		elements: {
			title: (root) =>
				$qsa(
					root,
					// 非预览模式的样式跟正常的不一样
					!preview_mode
						? ['.splitS-left .mark_name', '.line_wid_half.fl,.line_wid_half.fr'].join(',')
						: [
								':scope > h3',
								':scope > div:not(.stem_answer,.mark_answer)',
								':scope > p',
								'.line_wid_half.fl,.line_wid_half.fr'
						  ].join(',')
				).filter((e) => !!e.textContent?.trim()),
			options: '.answerBg .answer_p, .textDIV, .eidtDiv',
			type: type === 'exam' ? 'input[name^="type"]' : 'input[id^="answertype"]',
			lineAnswerInput: '.line_answer input[name^=answer]',
			lineSelectBox: '.line_answer_ct .selectBox ',
			/** 阅读理解 */
			reading: '.reading_answer',
			/** 完形填空 */
			filling: '.filling_answer',
			/** 新版整卷：题组子题（听力题 19 / 阅读理解 15），与章节测验同构 */
			listeningItems: '.readComprehensionQues .readCompreHensionItem'
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/**
		 * 默认搜题方法构造器。
		 *
		 * 资源等待挂在这一层而不是 createAnswerer 内部：整卷 worker 由 commonWork 同步创建，
		 * 无法在建 worker 前 await；同时 cx-mathjax-ai-compat 会用 AST 单独提取搜题区域执行，
		 * 在那里引用闭包变量会变成 ReferenceError。
		 */
		answerer: async (elements, ctx) => {
			await waitCxExamResources();
			return answerQuestion(elements, ctx);
		},

		work: async (ctx) => {
			const { elements, searchInfos } = ctx;

			// 在非预览模式下会出现多个干扰项 type，这里提取正确的

			/**
			 * 新版整卷骨架：题根是 `.singleQuesId` 包裹的 `.TiMu`，结构与章节测验同构，
			 * 走章节测验已验证的写入协议；旧版 `.questionLi` 保持原有分支与选择器不变。
			 *
			 * 必须按题根自身判定而不是闭包变量：本回调会被测试用 AST 单独提取执行，
			 * 引用闭包变量会在提取后变成 ReferenceError。
			 */
			const isModern = !!ctx.root?.classList?.contains('TiMu') && !ctx.root.classList.contains('questionLi');

			/**
			 * 题型码：隐藏框读不出时回退题根 `.TiMu[data]`（仅新版生效，旧版行为不变）。
			 */
			const typeCode = readCXQuestionTypeCode(elements.type as HTMLInputElement[]);
			const rootCode = ctx.root?.getAttribute('data')?.trim() ?? '';
			const code = isModern && typeCode < 0 && /^\d+$/.test(rootCode) ? Number(rootCode) : typeCode;
			const type = getQuestionType(code);

			if (isModern) {
				if (type === 'single' || type === 'multiple' || type === 'judgement') {
					return await cxExamChoiceHandle(searchInfos, ctx.root, ctx, type);
				}
				if (type === 'completion') {
					return await cxExamBlankHandle(searchInfos, ctx.root, ctx);
				}
				if ((type === 'listening' || type === 'reader') && elements.listeningItems?.length) {
					return groupHandle(
						searchInfos,
						elements.listeningItems as HTMLElement[],
						ctx.answerSeparators,
						type === 'reader' ? 'reader' : 'listening'
					);
				}
				if (type === 'line') {
					return await lineHandle(searchInfos, ctx);
				}
				if (type === 'evaluation') {
					if (!isEvaluationQuestionRoot(ctx.root)) {
						const msg = '测评题选项形态与已采集结构不符，本题未作答。';
						$console.warn(msg);
						$message.warn({ content: msg, duration: 0 });
						return { finish: false, error: msg };
					}
					return await evaluationHandle(searchInfos, ctx.root, ctx);
				}
				/** 共用选项题与排序题：整卷提交必答，但本版未采集到真实 DOM，只告警不点击 */
				if (type === 'common_options') {
					const msg = '共用选项题形态未采集，本题未作答。';
					$console.warn(msg);
					$message.warn({ content: msg, duration: 0 });
					return { finish: false, error: msg };
				}
				warnUnknownCXQuestionType(code);
				return { finish: false };
			}

			if (type && (type === 'completion' || type === 'multiple' || type === 'judgement' || type === 'single')) {
				const resolver = createDefaultQuestionResolver(ctx, (o) => extractTextWithImages(o).text)[type];
				return await resolver(searchInfos, elements.options as HTMLElement[], async (type, answer, option) => {
					// 如果存在已经选择的选项
					if (type === 'judgement' || type === 'single' || type === 'multiple') {
						if (option?.parentElement && $qsa(option.parentElement, '[class*="check_answer"]').length === 0) {
							option.click();
							await $.sleep(500);
						}
					} else if (type === 'completion' && answer.trim()) {
						const formatted = formatCompletionAnswer(answer);
						const text = option?.querySelector('textarea');
						const textareaFrame = option?.querySelector('iframe');
						if (text) {
							text.value = formatted;
						}
						if (textareaFrame?.contentDocument) {
							textareaFrame.contentDocument.body.textContent = formatted;
						}
						if (option?.parentElement?.parentElement) {
							/** 如果存在保存按钮则点击 */
							$qs(option?.parentElement?.parentElement, '[onclick*=saveQuestion]')?.click();
							await $.sleep(500);
						}
					}
				});
			}
			// 连线题自定义处理
			else if (type && type === 'line') {
				const lineSelectBox = $qsa(ctx.root, '.line_answer_ct .selectBox ');
				// 第二组（右侧列表）图片顺序对应字母 A、B、C...
				const secondGroupImages = $qsa<HTMLImageElement>(ctx.root, '.line_wid_half.fr img').map((img) => img.src);
				for (const answers of searchInfos.map((info) => info.results.map((res) => res.answer))) {
					let ans = answers;
					if (ans.length === 1) {
						ans = splitAnswer(ans[0]);
					}
					if (ans.filter(Boolean).length !== 0 && ans.length === lineSelectBox.length) {
						// 先将答案映射为第二组选项字母（支持图片占位符），全部可解析才执行选择
						const resolved = ans.map((item) => resolveCxLineAnswer(elements.title, secondGroupImages, item));
						if (resolved.every((item): item is string => !!item)) {
							const links = lineSelectBox.map((box, i) =>
								$qsa(box, 'li[data] a').find((link) => link.parentElement?.getAttribute('data') === resolved[i])
							);
							if (!links.every(Boolean)) continue;
							for (const link of links) {
								link!.click();
								await $.sleep(200);
							}
							return { finish: true };
						}
					}
				}

				return { finish: false };
			}
			// 完形填空
			else if (type && type === 'fill') {
				return readerAndFillHandle(searchInfos, elements.filling);
			}
			// 阅读理解
			else if (type && type === 'reader') {
				return readerAndFillHandle(searchInfos, elements.reading);
			}
			// 测评题（21）：仅在具备已采集形态时作答，整卷 DOM 未采集，形态不符只告警不点击
			else if (type === 'evaluation') {
				if (!isEvaluationQuestionRoot(ctx.root)) {
					const msg = '测评题选项形态与已采集结构不符，本题未作答。';
					$console.warn(msg);
					$message.warn({ content: msg, duration: 0 });
					return { finish: false, error: msg };
				}
				return await evaluationHandle(searchInfos, ctx.root, ctx);
			}

			/** 题型码无法映射时显式提示，取代原先的静默 finish:false */
			warnUnknownCXQuestionType(code);
			return { finish: false };
		},

		/** 检测到题目（非预览模式：在结果面板提前占位"等待搜索中"，预览模式整卷逐项更新无需占位） */
		onQuestionDetected(current) {
			if (preview_mode) {
				return;
			}
			updateDynamicResult(current, workOrExamQuestionTitleText);
		},

		/** 元素准备完毕后回调（仅一次）：整卷模式填充全部题目，面板立即显示全部题目 */
		async onResultsInit(_curr, _index, res) {
			if (!preview_mode) {
				return;
			}
			await CommonProject.scripts.workResults.methods.fillAll(
				res.map((r, i) => simplifyWorkResult(r, workOrExamQuestionTitleText, i))
			);
		},

		/** 完成答题后 */
		async onResultsUpdate(current, index, res) {
			// 非预览模式：逐题更新（等待搜索中→等待答题中→已答题/失败），想要清空只能手动清空
			if (!preview_mode) {
				return updateDynamicResult(current, workOrExamQuestionTitleText);
			}

			await CommonProject.scripts.workResults.methods.update(
				index,
				simplifyWorkResult(current, workOrExamQuestionTitleText, index)
			);
		}
	});

	if (preview_mode) {
		enableSingleQuestionRetry(
			worker,
			createCXQuestionRetryAdapter({
				layout: 'exam',
				type: (ctx) => {
					const type = getQuestionType(readCXQuestionTypeCode(ctx.elements.type as HTMLInputElement[]));
					return ['single', 'multiple', 'judgement', 'completion'].includes(type || '')
						? (type as QuestionTypes)
						: undefined;
				},
				optionText: (option) => extractTextWithImages(option).text
			})
		);
		worker
			.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug })
			.then(() => {
				$message.info({ content: '作业/考试完成，请自行检查后保存或提交。', duration: 0 });
				worker.emit('done');
			})
			.catch((err) => {
				console.error(err);
				$message.error('答题程序发生错误 : ' + err.message);
			});
	} else {
		const getNextBtn = () => $qs('[onclick="getTheNextQuestion(1)"]');
		let next = getNextBtn();

		(async () => {
			while (next && worker.isClose === false) {
				// 逐题切换后新渲染的加密文字需增量解密（映射表已缓存，毫秒级）
				await ensureCxFontDecrypted();
				await worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
				if (worker.isClose) break;
				$message.info({ content: '已完成，即将下一题', duration: 0 });
				await $.sleep(3000);
				if (worker.isClose) break;
				next = getNextBtn();
				next?.click();
				await $.sleep(1000);
			}

			$message.success({ content: '作业/考试完成，请自行检查后保存或提交。', duration: 0 });
			worker.emit('done');
			// 搜索完成后才会同步答案与题目的显示，防止题目错乱
			CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType = 'cx';
		})();
	}

	return worker;
}

/**
 * 26年新版随堂练习界面，单独界面-从侧边栏任务中进入
 */
function mobilelearn(opts: CommonWorkOptions) {
	$message.info(`开始作业随堂练习`);

	CommonProject.scripts.workResults.methods.init();

	function titleText(el: HTMLElement): string {
		const clone = el.cloneNode(true) as HTMLElement;
		return extractTextWithImages(clone).text;
	}

	const redundanceWords = opts.redundanceWordsText.split('\n').filter(Boolean);
	const titleTransform = (titles: (HTMLElement | undefined)[]) =>
		titles
			.filter((t) => t?.innerText)
			.map((t) =>
				t
					? removeRedundantWords(StringUtils.of(titleText(t)).nowrap(' ').nospace().toString().trim(), redundanceWords)
					: ''
			)
			.join(',');

	// 这里跟章节测试的连线题不一样，章节测试是新版连线题
	/** 新建答题器 */
	const worker = new OCSWorker({
		root: '.question-item',
		elements: {
			title: '.question-name .html-content-box',
			options: '.option-result',
			/** 题型码字段：页面提供时优先于题根 class 判定；缺失时自动回退 */
			type: 'input[id^="answertype"], input[name^="type"]'
		},
		thread: opts.thread ?? 1,
		answerSeparators: opts.answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: createCommonAnswerer({
			// Plus 单题重做仍需可信预处理，入口解密沿用上游；复用缓存处理晚渲染文字。
			beforeSearch: opts.answererWrappers.some((wrapper) => wrapper.ai || wrapper.aiEnsemble)
				? () => ensureCxFontDecrypted()
				: undefined,
			titleTransform: (elements, ctx) => {
				if (elements.title) {
					return titleTransform(elements.title);
				}
				return '';
			},
			answererWrappers: opts.answererWrappers,
			period: opts.period
		}),

		work: {
			type(ctx) {
				/**
				 * 题型判定：题型码优先，题根 class 仅作回退。
				 *
				 * 原实现只看 `root.classList`，听力题/阅读理解/连线题/测评题一律被错判成
				 * 单选/多选/判断/填空。页面带 `#answertype<id>` 时以题型码为准；
				 * 题型码读不出（如本测试的离线 fixture）才回退原有的 class 判定，行为不变。
				 */
				const code = readCXQuestionTypeCode((ctx.elements.type ?? []) as HTMLInputElement[]);
				const byCode = getQuestionType(code);
				if (byCode === 'single' || byCode === 'multiple' || byCode === 'judgement' || byCode === 'completion') {
					return byCode;
				}
				const cl = ctx.root.classList;
				return cl.contains('single-choice')
					? 'single'
					: cl.contains('multiple-choice')
					? 'multiple'
					: ctx.elements.options.length === 2
					? 'judgement'
					: 'completion';
			},
			async handler(type, answer, option, ctx) {
				// 如果存在已经选择的选项
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					if (!option?.classList.contains('active')) {
						option.click();
						await $.sleep(500);
					}
				} else if (type === 'completion' && answer.trim()) {
					const formatted = formatCompletionAnswer(answer);
					const text = option?.querySelector('textarea');
					const textareaFrame = option?.querySelector('iframe');
					if (text) {
						text.value = formatted;
					}
					if (textareaFrame?.contentDocument) {
						textareaFrame.contentDocument.body.textContent = formatted;
					}
					if (option?.parentElement?.parentElement) {
						/** 如果存在保存按钮则点击 */
						$qs(option?.parentElement?.parentElement, '[onclick*=saveQuestion]')?.click();
						await $.sleep(500);
					}
				}
			}
		},
		/** 元素准备完毕后回调（仅一次）：填充全部题目，面板立即显示全部题目 */
		async onResultsInit(_curr, _index, res) {
			await CommonProject.scripts.workResults.methods.fillAll(
				res.map((r, i) => simplifyWorkResult(r, titleTransform, i))
			);
		},

		/** 完成答题后 */
		async onResultsUpdate(current, index, res) {
			await CommonProject.scripts.workResults.methods.update(index, simplifyWorkResult(current, titleTransform, index));
		}
	});

	enableSingleQuestionRetry(
		worker,
		createCXQuestionRetryAdapter({
			layout: 'practice',
			type: (ctx) =>
				typeof worker.opts.work === 'object' && typeof worker.opts.work.type === 'function'
					? worker.opts.work.type(ctx)
					: undefined,
			optionText: (option) => extractTextWithImages(option).text
		})
	);
	worker
		.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug })
		.then(() => {
			$message.info({ content: '随堂练习完成，请自行检查后保存或提交。', duration: 0 });
			worker.emit('done');
		})
		.catch((err) => {
			console.error(err);
			$message.error('答题程序发生错误 : ' + err.message);
		});

	return worker;
}

function questionnaire(opts: CommonWorkOptions) {
	$message.info(`开始问卷调查`);

	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'cx-questionnaire'
	});

	function titleText(el: HTMLElement): string {
		const clone = el.cloneNode(true) as HTMLElement;
		return extractTextWithImages(clone).text;
	}

	const redundanceWords = opts.redundanceWordsText.split('\n').filter(Boolean);
	const titleTransform = (titles: (HTMLElement | undefined)[]) =>
		titles
			.filter((t) => t?.innerText)
			.map((t) =>
				t
					? removeRedundantWords(StringUtils.of(titleText(t)).nowrap(' ').nospace().toString().trim(), redundanceWords)
					: ''
			)
			.join(',');

	// 这里跟章节测试的连线题不一样，章节测试是新版连线题
	/** 新建答题器 */
	const worker = new OCSWorker({
		root: '.question-item',
		elements: {
			title: '.topic-txt',
			options: '.optionContent, .textarea-box'
		},
		thread: opts.thread ?? 1,
		answerSeparators: opts.answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: createCommonAnswerer({
			titleTransform: (elements, ctx) => {
				if (elements.title) {
					return titleTransform(elements.title);
				}
				return '';
			},
			answererWrappers: opts.answererWrappers,
			period: opts.period
		}),

		work: async (ctx) => {
			const { elements, searchInfos } = ctx;
			const typeInput = $qs<HTMLInputElement>(ctx.root, '.que-type');
			const type = getQuestionType(parseInt(typeInput?.value || '-1'));

			if (type && (type === 'completion' || type === 'multiple' || type === 'judgement' || type === 'single')) {
				const resolver = createDefaultQuestionResolver(ctx, (o) => extractTextWithImages(o).text)[type];
				return await resolver(searchInfos, elements.options as HTMLElement[], async (type, answer, option) => {
					// 如果存在已经选择的选项
					if (type === 'judgement' || type === 'single' || type === 'multiple') {
						if (
							option?.parentElement &&
							!$qs<HTMLInputElement>(option.parentElement, 'input[name*="answer"]')?.checked
						) {
							option.click();
							await $.sleep(500);
						}
					} else if (type === 'completion' && answer.trim()) {
						const formatted = formatCompletionAnswer(answer);
						const text = option?.querySelector('textarea');
						const textareaFrame = option?.querySelector('iframe');
						if (text) {
							text.value = formatted;
						}
						if (textareaFrame?.contentDocument) {
							textareaFrame.contentDocument.body.textContent = formatted;
						}
						if (option?.parentElement?.parentElement) {
							/** 如果存在保存按钮则点击 */
							$qs(option?.parentElement?.parentElement, '[onclick*=saveQuestion]')?.click();
							await $.sleep(500);
						}
					}
				});
			}
			return { finish: false };
		},

		/** 元素准备完毕后回调（仅一次）：填充全部题目，面板立即显示全部题目 */
		async onResultsInit(_curr, _index, res) {
			await CommonProject.scripts.workResults.methods.fillAll(
				res.map((r, i) => simplifyWorkResult(r, titleTransform, i))
			);
		},

		/** 完成答题后 */
		async onResultsUpdate(current, index, res) {
			await CommonProject.scripts.workResults.methods.update(index, simplifyWorkResult(current, titleTransform, index));
		}
	});

	worker
		.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug })
		.then(() => {
			$message.info({ content: '问卷填写完成，请自行检查后保存或提交。', duration: 0 });
			worker.emit('done');
		})
		.catch((err) => {
			console.error(err);
			$message.error('答题程序发生错误 : ' + err.message);
		});

	return worker;
}

/**
 * 加密文字识别（字形置换解密）
 *
 * 超星 font-cxsecret 加密原理：页面内嵌 base64 字体（SourceHanSansCN-Normal 子集），
 * 字体中码点 X 的字形轮廓实际画的是另一个字，浏览器渲染正常但 HTML 文本是乱码。
 *
 * 本实现使用"位图特征匹配"解密（utils/font-decrypt 框架）：
 * 渲染密文字 -> 与官方原版字体的预计算特征表做最近邻匹配 -> 还原真实字符。
 * 相比旧的 typr.js 路径哈希方案，优势是抗"轮廓扰动"（新版 cx 字体的撇捺位移），
 * 特征表由官方字体一次生成，无需随平台改字体而更新维护。
 *
 * @see 算法详解见 utils/font-decrypt/bitmap.ts 文件头注释
 * @see 参考 https://bbs.tampermonkey.net.cn/thread-2303-1-1.html
 */
/**
 * 字体解密（首破 + 增量模式）
 *
 * 解密需拉取特征表并逐字破解、耗时数秒；若答题先开始，第一题会以密文搜题导致乱码。
 * 因此所有答题路径统一在入口等待：创建 OCSWorker / 获取题目元素 / 广播开始状态之前
 * await ensureCxFontDecrypted，保证后续取题时 DOM 必是明文。
 * 注意章节测试在 iframe 中，必须传入 iframe 的 document，否则外层文档无加密元素会立即放行。
 *
 * 完整破解只跑一次并缓存映射表；题目后渲染/页面重绘产生的加密元素，
 * 复用映射表增量解密（纯文本替换，毫秒级）。
 */
let cxFontMap: Record<string, string> | undefined;
let cxFontCrackJob: Promise<Record<string, string> | undefined> | undefined;
/** 破解已失败过（不再重试，避免每次搜题重复耗时破解） */
let cxFontCrackFailed = false;

/** 完整破解（幂等，只跑一次）：提取加密字体并破解当前出现的密文字符 */
function crackCxFontOnce(doc: Document): Promise<Record<string, string> | undefined> {
	if (!cxFontCrackJob) {
		cxFontCrackJob = (async () => {
			// 从 @font-face 的 data URI 中提取加密字体
			const fontBuffer = extractFontFromStyle(doc, 'font-cxsecret');
			if (!fontBuffer) {
				$console.log('未检测到加密文字。');
				return undefined;
			}
			const fonts = CXAnalyses.getSecretFont(doc);
			if (fonts.length === 0) {
				return undefined;
			}

			const t = Date.now();
			try {
				// 只破解页面实际出现的字符（通常几十个），避免全字表扫描
				const { map, details } = await crackFont(fontBuffer, collectChars(fonts), {
					refTableUrl: CX_SECRET_REF_TABLE_URL,
					refTableFallbackUrl: CX_SECRET_REF_TABLE_FALLBACK_URL,
					onProgress: (done, total) => console.log(`加密文字识别中 ${done}/${total}`)
				});
				const lowMargin = details.filter((d) => d.margin < 0.3);
				if (lowMargin.length > 0) {
					const msg = `有 ${lowMargin.length} 个字符识别置信度较低，可能存在误差`;
					$console.warn(msg);
					console.log(msg, lowMargin);
				}
				$console.info('文字解密完成，耗时 ' + ((Date.now() - t) / 1000).toFixed(1) + ' 秒');
				return map;
			} catch (err) {
				cxFontCrackFailed = true;
				$console.error('加密文字识别失败：', String(err));
				$message.error('加密文字识别失败：' + String(err));
				return undefined;
			}
		})();
	}
	return cxFontCrackJob;
}

/**
 * 字体解密守卫（幂等增量）：
 * - 页面无加密元素：立即放行（不缓存否定结论，覆盖题目后渲染场景）
 * - 已有映射表：增量解密新渲染的加密元素（毫秒级）
 * - 首次发现加密元素：等待完整破解（秒级）
 */
async function ensureCxFontDecrypted(doc: Document = document): Promise<void> {
	if (cxFontCrackFailed) {
		return;
	}
	const fonts = CXAnalyses.getSecretFont(doc);
	if (fonts.length === 0) {
		return;
	}

	if (!cxFontMap) {
		cxFontMap = await crackCxFontOnce(doc);
		if (!cxFontMap) {
			// 字体/题目尚未渲染完成：清空任务允许下次搜题重试（破解失败已由 cxFontCrackFailed 拦截）
			cxFontCrackJob = undefined;
			return;
		}
	}

	// 增量应用映射表并移除加密标记（移除后 getSecretFont 不再选中，天然幂等）
	/** 超星加密字体是 CJK 字形置换，纯 ASCII 文本只可能是明文，跳过以免误改英文题干 */
	decryptElements(fonts, cxFontMap, { skipAsciiOnlyText: true });
	fonts.forEach((el) => el.classList.remove('font-cxsecret'));
}

/**
 * cx分析工具
 */
const CXAnalyses = {
	/** 是否处于闯关模式或者解锁模式 */
	isInSpecialMode() {
		return (top?.document ? $qsa(top.document, '.catalog_points_sa,.catalog_points_er') : []).length !== 0;
	},
	/** 是否为闯关模式，并且当前章节卡在最后一个待完成的任务点 */
	async isStuckInBreakingMode() {
		const BREAKING_RETRY_COUNT = 3;
		if (this.isInSpecialMode()) {
			const chapter = top?.document ? $qs(top.document, '.posCatalog_active') : undefined;
			if (chapter) {
				const id = chapter.getAttribute('id');
				if (id) {
					// 超星好像会重绘组件，导致无法绑定属性到元素中，所以这里使用页面全局变量存储
					const counter = (await $store.getTab('chapter_counter')) || Object.create({});
					let count = Reflect.get(counter, id);
					count = count || 1;

					let res = false;
					if (count >= BREAKING_RETRY_COUNT) {
						Reflect.set(counter, id, 1);
						res = true;
					} else {
						Reflect.set(counter, id, count + 1);
					}
					await $store.setTab('chapter_counter', counter);
					return res;
				}
			}
		}
		return false;
	},
	/**
	 * 是否处于最后一小节
	 * 当小节为0，返回 true
	 */
	isInFinalTab() {
		// 上方小节任务栏
		const tabs = top?.document ? $qsa(top.document, '.prev_ul li') : [];
		if (tabs.length === 0) {
			return true;
		}
		return tabs[tabs.length - 1].classList.contains('active');
	},
	/** 是否处于最后一个章节 */
	isInFinalChapter() {
		return (top?.document ? $qsa(top.document, '.posCatalog_select') : [])
			.pop()
			?.classList.contains('posCatalog_active');
	},
	/** 是否完成全部章节 */
	isFinishedAllChapters() {
		return this.getChapterInfos().every((chapter) => chapter.unFinishCount === 0);
	},
	/** 获取所有章节信息 */
	getChapterInfos() {
		return (top?.document ? $qsa(top.document, '[onclick^="getTeacherAjax"]') : []).map((el) => ({
			element: el as HTMLElement,
			chapterId: el.getAttribute('onclick')?.match(/\('(.*)','(.*)','(.*)'\)/)?.[3],
			// @ts-ignore
			unFinishCount: parseInt(el.parentElement.querySelector('.jobUnfinishCount')?.value || '0')
		}));
	},
	scrollToActiveChapter() {
		const activeChapter = top?.document ? $qs(top.document, '.posCatalog_active') : undefined;
		if (activeChapter) {
			activeChapter.scrollIntoView({ behavior: 'smooth', block: 'center' });
		}
	},
	/**
	 * 等待并获取章节信息，直到获取到章节信息为止
	 * - 可设置超时时间（单位秒），默认10秒
	 * - 超时后返回空数组
	 */
	waitForChapterInfos(timeout = 10) {
		return new Promise<any[]>((resolve, reject) => {
			const interval = setInterval(() => {
				const res = this.getChapterInfos();
				if (res.length > 0) {
					clearInterval(interval);
					clearInterval(to);
					resolve(res);
				}
			}, 1000);

			const to = setTimeout(() => {
				clearInterval(interval);
				resolve([]);
			}, timeout * 1000);
		});
	},
	/** 检测页面是否使用字体加密 */
	getSecretFont(doc: Document = document) {
		return $qsa(doc, '.font-cxsecret').map((font) => {
			// 这里吧选项按钮和文字分离，如果不分离的话 .font-cxsecret 元素下面还包含选项按钮时，替换时会吧按钮也删除掉导致选项按钮不可用
			const after = font.querySelector('.after');
			return after === null ? font : after;
		}) as HTMLElement[];
	},
	/**
	 * 检测当前章节是否完成
	 */
	isCurrentChapterFinished() {
		const job = top?.document ? $qs(top.document, '.posCatalog_active') : undefined;
		if (job) {
			if (job.querySelector('.icon_Completed') !== null) {
				return true;
			}
		}
		return false;
	}
};

/**
 * 屏蔽倍速限制
 */
function rateHack() {
	state.study.hacked = false;
	let dragCount = 0;
	try {
		hack();
		window.document.addEventListener('readystatechange', hack);
		window.addEventListener('load', hack);
	} catch (e) {
		console.error(e);
	}

	function hack() {
		const videojs = $gm.unsafeWindow.videojs;
		const Ext = $gm.unsafeWindow.Ext;

		if (typeof videojs !== 'undefined' && typeof Ext !== 'undefined') {
			if (state.study.hacked) {
				return;
			}
			state.study.hacked = true;

			const _origin = videojs.getPlugin('seekBarControl');
			const plugin = videojs.extend(videojs.getPlugin('plugin'), {
				constructor: function (videoExt: any, data: any) {
					const _sendLog = data.sendLog;
					data.sendLog = (...args: any[]) => {
						if (args[1] === 'drag') {
							dragCount++;
							// 开始播放的时候偶尔会卡顿，导致一直触发 drag 事件（超星的BUG）
							// 这里如果卡顿太多，尝试暂停视频，然后等待视频自动开始。
							if (dragCount > 100) {
								dragCount = 0;
								$qs<HTMLVideoElement>('video')?.pause();
							}
						} else {
							_sendLog.apply(data, args);
						}
					};

					_origin.apply(_origin.prototype, [videoExt, data]);
				}
			});

			videojs.registerPlugin('seekBarControl', plugin);

			// 重写超星视频插件
			Ext.define('ans.VideoJs', {
				override: 'ans.VideoJs',
				constructor: function (data: any) {
					this.addEvents(['seekstart']);
					this.mixins.observable.constructor.call(this, data);
					const vjs = videojs(data.videojs, this.params2VideoOpt(data.params), function () {});
					Ext.fly(data.videojs).on('contextmenu', function (f: any) {
						f.preventDefault();
					});
					Ext.fly(data.videojs).on('keydown', function (f: any) {
						if (f.keyCode === 32 || f.keyCode === 37 || f.keyCode === 39 || f.keyCode === 107) {
							f.preventDefault();
						}
					});

					// 保存清晰度设置
					if (vjs.videoJsResolutionSwitcher) {
						vjs.on('resolutionchange', function () {
							const cr = vjs.currentResolution();
							const re = cr.sources ? cr.sources[0].res : false;
							Ext.setCookie('resolution', re);
						});
					}

					// 保存公网设置
					if (vjs.videoJsPlayLine) {
						vjs.on('playlinechange', function () {
							const cp = vjs.currentPlayline();
							Ext.setCookie('net', cp.net);
						});
					}

					// 下面连着一个倍速限制方法，这里直接不写，实现可以倍速
				}
			});
		}
	}
}

/**
 * cx 任务学习
 */
export async function study(opts: typeof CXProject.scripts.study.cfg) {
	await $.sleep(3000);

	const searchedJobs: Job[] = [];

	let searching = true;

	let attachmentCount: number = $gm.unsafeWindow.attachments?.length || 0;

	const wait_timeout = 3 + attachmentCount * 2;

	/** 考虑到网速级慢的同学，所以10秒后如果还没有任务点才停止 */
	setTimeout(
		() => {
			searching = false;
		},
		opts.jobSearchTimeOut ? parseInt(opts.jobSearchTimeOut.toFixed(0)) * 1000 : Math.min(wait_timeout, 10) * 1000
	);

	/**
	 * 递归运行任务点，一旦有新的任务点被检测到直接开始
	 * 如果10秒内既没有任务点，也暂停了搜索，则当前则没有任务点
	 */
	const runJobs = async () => {
		const job = searchJob(opts, searchedJobs);
		// 如果存在任务点
		if (job && job.func) {
			try {
				await job.func();
			} catch (e) {
				$console.error('未知错误', e);
			}

			await $.sleep(1000);
			await runJobs();
		}
		// 每次 search 一次，就减少一次文件数量
		// 如果不加这个判断，三个任务中，中间的任务不是任务点，则会导致下面的任务全部不执行。
		else if (attachmentCount > 0) {
			attachmentCount--;
			await $.sleep(1000);
			await runJobs();
		}
		// 或者正在搜索
		else if (searching) {
			await $.sleep(1000);
			await runJobs();
		}
	};

	await runJobs();

	// @ts-ignore
	top._preChapterId = '';

	// 积分课标记处理
	if (CXAnalyses.isInFinalTab() && CXProject.scripts.jfk.methods.isJFK(location.href)) {
		CXProject.scripts.jfk.cfg.study_status = 'finish';
		return;
	}

	// 手动模式
	if (CXProject.scripts.study.cfg.mode === 'manually') {
		const msg = '页面任务点已完成，自动跳转功能已在设置关闭，请手动切换下一页。';
		$message.warn({ content: msg, duration: 0 });
		$console.warn(msg);
		return;
	}

	// 闯关模式卡死
	if (CXAnalyses.isInFinalTab() && (await CXAnalyses.isStuckInBreakingMode())) {
		return $modal.confirm({
			content: $ui.notes([
				'⚠️检测到当前课程为闯关模式（有小旗帜图标）, 但是已经重复进入多次，应该是章节测试没有完成，或者其他情况导致。',
				'解决方法：',
				'1.👉 手动完成章节测试，然后手动点击下一章',
				'2.🌐 题库方面： 尽量开启带有AI搜题功能的题库',
				'3.⚙️ 设置推荐：',
				$ui.notes([' 全局设置-提交率：强制提交', ' 全局设置-随机答题：开启', ' 全局设置-随机填空：开启'])
			]),
			maskCloseable: true,
			cancelButtonText: '我自己设置',
			confirmButtonText: '自动应用推荐的设置',
			onConfirm() {
				CommonProject.scripts.settings.cfg.upload = 'force';
				CommonProject.scripts.settings.cfg['randomWork-choice'] = true;
				CommonProject.scripts.settings.cfg['randomWork-complete'] = true;
			}
		});
	}

	// 全部小节、章节便利完成判断
	if (CXAnalyses.isInFinalChapter() && CXAnalyses.isInFinalTab()) {
		let content = '';

		if (opts.backToFirstWhenFinish) {
			content = '已经抵达最后一个章节，10秒后返回第一个章节重新开始。';
			setTimeout(() => {
				if (top?.document) {
					$qs(top.document, '.posCatalog_name')?.click();
				}
			}, 10 * 1000);
		} else {
			if (CXAnalyses.isFinishedAllChapters()) {
				content = '全部任务点已完成！';
			} else {
				content = '已经抵达最后一个章节！但仍然有任务点未完成，请手动切换至未完成的章节。';
				$modal.alert({ content: content });
			}
		}

		$msgwc.info({ content, duration: 30 });
		CommonProject.scripts.settings.methods.notificationBySetting(content, {
			duration: 0,
			extraTitle: '超星学习通学习脚本'
		});
		return;
	}

	const msg = '页面任务点已完成，即将跳转。' + `(${CXProject.scripts.study.cfg.mode})`;
	$message.success({ content: msg });
	$console.info(msg);
	await $.sleep(3000);

	// 智能模式，并且当前已经完成全部小节，则自动跳章节
	if (
		CXProject.scripts.study.cfg.mode === 'job' &&
		CXAnalyses.isInFinalTab() &&
		// 闯关模式下无法使用智能模式
		CXAnalyses.isInSpecialMode() === false
	) {
		// 检测当前章节是否完成，如果已经完成则下一章
		// 如果没有需要完成的章节，则暂停运行
		const chapters = CXAnalyses.getChapterInfos();
		const currentIndex = chapters.findIndex((info) =>
			info.element.parentElement?.classList.contains('posCatalog_active')
		);
		const next_chapter = chapters.find((info, index) => {
			return index > currentIndex && info.unFinishCount > 0;
		});

		if (!next_chapter) {
			const content = '全部任务点已完成！';
			$modal.alert({ content: content });
			CommonProject.scripts.settings.methods.notificationBySetting(content, {
				duration: 0,
				extraTitle: '超星学习通学习脚本'
			});
			return;
		}

		next_chapter?.element?.click();
		setTimeout(() => {
			CXAnalyses.scrollToActiveChapter();
		}, 1000);
		return;
	}

	// 自动下一章（包含自动下一章的算法）
	const curCourseId = $qs<HTMLInputElement>(top?.document || document, '#curCourseId');
	const curChapterId = $qs<HTMLInputElement>(top?.document || document, '#curChapterId');
	const curClazzId = $qs<HTMLInputElement>(top?.document || document, '#curClazzId');
	const count = $qsa(top?.document || document, '#prev_tab .prev_ul li');

	// 自动下一个小节（点击下一节）
	if (curChapterId && curCourseId && curClazzId) {
		// @ts-ignore
		top._preChapterId = curChapterId.value;
		CXAnalyses.scrollToActiveChapter();
		// 等待跳转动画完成
		await $.sleep(200);

		/**
		 * count, chapterId, courseId, clazzid, knowledgestr, checkType
		 * checkType 就是询问当前章节还有任务点未完成，是否完成，这里直接不传，默认下一章
		 */
		// @ts-ignore
		top?.PCount.next(count.length.toString(), curChapterId.value, curCourseId.value, curClazzId.value, '');
	} else {
		$console.warn('参数错误，无法跳转下一章，请尝试手动切换。');
	}
}

function searchIFrame(root: Document) {
	let list: HTMLIFrameElement[] = $qsa<HTMLIFrameElement>(root, 'iframe');
	const result: HTMLIFrameElement[] = [];
	while (list.length) {
		const frame = list.shift();

		try {
			if (frame && frame?.contentWindow?.document) {
				result.push(frame);
				list = list.concat($qsa<HTMLIFrameElement>(frame.contentWindow.document, 'iframe'));
			}
		} catch (e) {
			// @ts-ignore
			console.log(e.message);
		}
	}
	return result;
}

/**
 * 搜索任务点
 */
function searchJob(opts: typeof CXProject.scripts.study.cfg, searchedJobs: Job[]): Job | undefined {
	const knowCardWin = $gm.unsafeWindow;

	const searchJobElement = (root: HTMLIFrameElement) => {
		return domSearch(
			{
				videojs: '#video,#audio',
				chapterTest: '.TiMu',
				read: '#img.imglook',
				pptWithAudio: '.swiper-container',
				hyperlink: '#hyperlink',
				timereader: 'iframe[name="bookifame"][src*="timing"]'
			},
			root.contentWindow!.document
		);
	};

	const search = (root: HTMLIFrameElement): Job | undefined => {
		const win = root.contentWindow;

		const { videojs, read, chapterTest, hyperlink, pptWithAudio, timereader } = searchJobElement(root);

		if (win && (videojs || read || chapterTest || hyperlink || pptWithAudio || timereader)) {
			// 获取任务点数据字符串
			const frame_data_str =
				win.frameElement?.getAttribute('data') ||
				// 带音频的PPT，套了两层iframe
				(win.frameElement as HTMLIFrameElement)?.contentWindow?.parent.frameElement?.getAttribute('data') ||
				'{}';
			const frame_data = JSON.parse(frame_data_str);
			const target_jobid = frame_data.jobid || frame_data._jobid;
			if (!target_jobid) {
				return;
			}

			// 获取任务点数据
			const attachment: Attachment | undefined = (knowCardWin.attachments as any[]).find((attachment) => {
				const attachment_jobid = attachment.jobid || attachment.property._jobid;
				if (!attachment_jobid) {
					return false;
				}
				return String(attachment_jobid) === String(target_jobid);
			});

			// 任务点去重
			if (attachment && searchedJobs.find((job) => job.mid === attachment.property.mid) === undefined) {
				const { name, title, bookname, author } = attachment.property;
				const jobName = name || title || (bookname ? bookname + author : undefined) || '未知任务';

				const work_type = attachment.job ? 'job' : attachment.isPassed ? 'finished' : 'not-job';

				let func: { (): Promise<any> } | undefined;

				if (videojs) {
					if (!CXProject.scripts.study.cfg.enableMedia) {
						const msg = `音视频自动学习功能已被关闭（在上方菜单栏，超星学习通-课程学习中开启）。${jobName} 即将跳过`;
						$message.warn({ content: msg, duration: 10 });
						$console.warn(msg);
					} else {
						if (
							// 未完成
							work_type === 'job' ||
							// 重复学习
							(work_type === 'finished' && opts.restudy) ||
							// 强制学习
							(work_type === 'not-job' && opts.forceLearn)
						) {
							func = () => {
								const msg =
									`即将${
										work_type === 'finished' && opts.restudy
											? '重新'
											: work_type === 'not-job' && opts.forceLearn
											? '强制'
											: ''
									}播放 : ` + jobName;
								$message.info({ content: msg });
								$console.log(msg);
								return JobRunner.media(opts, win.document);
							};
						}
					}
				} else if (chapterTest) {
					if (!CXProject.scripts.study.cfg.enableChapterTest) {
						const msg = `章节测试自动答题功能已被关闭（在上方菜单栏，超星学习通-课程学习中开启）。${jobName} 即将跳过`;
						$message.warn({ content: msg, duration: 10 });
						$console.warn(msg);
					} else {
						const status = $qs(win.document, '.testTit_status');

						// 已完成
						if (status?.classList.contains('testTit_status_complete')) {
							$msgwc.success(`章节测试已完成 : ` + jobName);
						} else {
							if (
								// 未完成
								work_type === 'job' ||
								// / 强制学习
								(work_type === 'not-job' && CommonProject.scripts.settings.cfg['work-when-no-job'])
							) {
								const workOptions = CommonProject.scripts.settings.methods.getWorkOptions();
								const readiness = inspectAIWorkConfiguration(workOptions);
								if (!readiness.ready) {
									$message.warn({ content: readiness.error, duration: 0 });
								} else {
									func = () => {
										$msgwc.info(`开始答题 : ` + jobName);
										return JobRunner.chapter(root, workOptions);
									};
								}
							}
							if (work_type === 'not-job' && CommonProject.scripts.settings.cfg['work-when-no-job'] === false) {
								$msgwc.warn(
									`当前作业 ${jobName} 不是任务点，但待完成，如需开启自动答题请前往：通用-全局设置，开启强制答题。`
								);
							}
						}
					}
				} else if (read || pptWithAudio || timereader) {
					if (!CXProject.scripts.study.cfg.enablePPT) {
						const msg = `PPT/书籍阅读功能已被关闭（在上方菜单栏，超星学习通-课程学习中开启）。${jobName} 即将跳过`;
						$message.warn({ content: msg, duration: 10 });
						$console.warn(msg);
					} else {
						if (attachment.job) {
							func = () => {
								const msg = `正在学习 : ` + jobName;
								$message.info({ content: msg });
								$console.log(msg);
								if (read) {
									return JobRunner.read(win);
								} else if (timereader) {
									return JobRunner.timereader(timereader as HTMLIFrameElement);
								} else {
									return JobRunner.readPPTWithAudio(win);
								}
							};
						}
					}
				} else if (hyperlink) {
					if (!CXProject.scripts.study.cfg.enableHyperlink) {
						const msg = `链接任务点已被关闭（在上方菜单栏，超星学习通-课程学习中开启）。${jobName} 即将跳过`;
						$message.warn({ content: msg, duration: 10 });
						$console.warn(msg);
					} else {
						if (attachment.job) {
							func = () => {
								const msg = `正在完成链接阅读任务 : ` + jobName;
								$message.info({ content: msg });
								$console.log(msg);
								return JobRunner.hyperlink(hyperlink);
							};
						}
					}
				}

				const job = {
					mid: attachment.property.mid,
					attachment: attachment,
					func: func
				};

				searchedJobs.push(job);

				return job;
			}
		}
	};

	let job;

	for (const iframe of searchIFrame(knowCardWin.document)) {
		job = search(iframe);
		if (job) {
			return job;
		}
	}

	return job;
}

/**
 * 永久固定显示视频进度
 */
export function fixedVideoProgress() {
	if (state.study.videojs) {
		const { bar } = domSearch({ bar: '.vjs-control-bar' }, state.study.videojs as any);
		if (bar) {
			bar.style.opacity = '1';
		}
	}
}

function getVideoQuizSubmit(doc: Document) {
	const submit = doc.querySelector<HTMLElement>('#video .ans-videoquiz #videoquiz-submit');
	if (
		submit?.getClientRects().length &&
		submit.ownerDocument.defaultView?.getComputedStyle(submit).visibility === 'visible'
	) {
		return submit;
	}
	return undefined;
}

/**
 * 检测“继续学习”按钮：弹题作答完成后平台会隐藏提交按钮并显示该按钮，
 * 需要点击它弹窗才会关闭、视频才会继续播放。
 */
function getVideoQuizContinue(doc: Document) {
	const continueBtn = doc.querySelector<HTMLElement>('#video .ans-videoquiz #videoquiz-continue');
	if (
		continueBtn?.getClientRects().length &&
		continueBtn.ownerDocument.defaultView?.getComputedStyle(continueBtn).visibility === 'visible'
	) {
		return continueBtn;
	}
	return undefined;
}

async function answerVideoQuiz(submit: HTMLElement, handled: Set<string>, isCurrent: () => boolean) {
	const root = submit.closest<HTMLElement>('.ans-videoquiz');
	if (!root) return;
	const options = $qsa<HTMLLabelElement>(root, '.ans-videoquiz-opt label');
	const inputs = options.map((option) => option.control);
	const inputType = inputs[0]?.getAttribute('type')?.toLowerCase();
	// 题干精确提取：克隆剔除法会把 .tkTopic_title（题型）与 .tkTopic_oper 操作区
	// （“提交中/继续/回答正确/回答错误/回看”）混入题干导致题库搜不到，实测 HTML 验证后改用 .tkItem_title
	const titleElement = root.querySelector<HTMLElement>('.tkItem_title');
	let title: { text: string; images: string[] };
	if (titleElement) {
		title = extractTextWithImages(titleElement);
	} else {
		// 兜底：剔除题型与操作区后再提取
		const titleNode = root.cloneNode(true) as HTMLElement;
		titleNode
			.querySelectorAll('.tkTopic_title, .tkTopic_oper, .ans-videoquiz-opt, button, input')
			.forEach((node) => node.remove());
		title = extractTextWithImages(titleNode);
	}
	const optionContents = options.map((option) => extractTextWithImages(option));
	const optionTexts = optionContents.map(({ text }) => text);
	const key = JSON.stringify([title.text, optionTexts]);
	if (handled.has(key)) return;

	const randomOption = (choices: HTMLLabelElement[]) => choices[Math.floor(Math.random() * choices.length)];
	const submitAvailable = () => isCurrent() && !submit.matches(':disabled, [aria-disabled="true"]');
	const answerRandomly = () => {
		if (!submitAvailable()) return;
		const choices = options.filter(
			(option, index) =>
				option.isConnected &&
				option.getClientRects().length &&
				!option.matches('[aria-disabled="true"]') &&
				!inputs[index]?.matches(':disabled, [aria-disabled="true"]')
		);
		const option = randomOption(choices);
		if (!option) {
			$message.warn('当前视频题没有可随机选择的选项，请手动作答。');
			return;
		}
		if (!(option.control as HTMLInputElement | null)?.checked) option.click();
		if (submitAvailable()) submit.click();
	};

	if (
		!title.text ||
		options.length < 2 ||
		new Set(optionTexts).size !== options.length ||
		(inputType !== 'radio' && inputType !== 'checkbox') ||
		!inputs.every(
			(input): input is HTMLInputElement =>
				input?.tagName === 'INPUT' &&
				(input as HTMLInputElement).type === inputType &&
				!(input as HTMLInputElement).disabled
		)
	) {
		// 已采取随机作答动作，标记处理避免反复触发
		handled.add(key);
		answerRandomly();
		return;
	}
	const { answererWrappers, period, answerSeparators } = CommonProject.scripts.settings.methods.getWorkOptions();
	if (!answererWrappers.length) {
		handled.add(key);
		answerRandomly();
		return;
	}
	const type = inputType === 'checkbox' ? 'multiple' : 'single';
	const ctx: WorkContext<{ options: string }> = {
		root,
		elements: { options },
		searchInfos: [],
		type,
		answerSeparators: answerSeparators.split(',').map((separator) => separator.trim())
	};
	const answerer = createCommonAnswerer({
		titleTransform: () => title,
		optionsTransform: () => ({
			text: optionTexts.join('\n'),
			items: optionContents,
			images: optionContents.flatMap(({ images }) => images)
		}),
		answererWrappers,
		period
	});
	const originalSelection = inputs.map((input) => input.checked);
	ctx.searchInfos = await answerer(ctx.elements, ctx);
	// 拿到搜索结果后再标记已处理：搜题失败（网络异常等）时下一次轮询仍可重试
	handled.add(key);
	if (!isCurrent()) return;
	const selected = new Set<HTMLElement>();
	const result = await createDefaultQuestionResolver(ctx, (_, index) => optionTexts[index])[type](
		ctx.searchInfos,
		options,
		(_, __, option) => {
			selected.add(option);
		}
	);
	if (!isCurrent()) return;
	if (
		inputs.some(
			(input, index) =>
				!input.isConnected ||
				input.disabled ||
				options[index].control !== input ||
				input.checked !== originalSelection[index]
		)
	)
		return;
	if (!result.finish || !selected.size) {
		selected.clear();
		selected.add(randomOption(options));
	}
	options.forEach((option, index) => {
		if (inputs[index].checked !== selected.has(option) && (type === 'multiple' || selected.has(option))) option.click();
	});
	if (
		submitAvailable() &&
		inputs.every((input, index) => input.isConnected && input.checked === selected.has(options[index]))
	) {
		submit.click();
		await handleVideoQuizResult(submit);
	}
}

/**
 * 处理视频弹题提交后的结果状态。
 *
 * 平台弹窗提交后不会自动关闭：答对显示 spanHas，答错显示 spanNot，
 * 部分课程显示 spanNotBack（回答错误，需回看指定分钟数）。
 * 若不做收尾，playFunction 会因弹窗仍在而拒绝恢复播放，导致视频卡死。
 * 这里等待判分结果、点击“继续学习”关闭弹窗恢复播放，命中强制回看时提示用户。
 *
 * 注意：提交后平台会隐藏 #videoquiz-submit（display:none），
 * 因此不能复用依赖提交按钮可见性的 isCurrent 作为有效性判断，
 * 否则判分等待与点击“继续学习”会被直接跳过，弹窗永远无法关闭。
 * 这里改用弹窗根节点是否仍在文档中作为有效性判断。
 */
async function handleVideoQuizResult(submit: HTMLElement) {
	const doc = submit.ownerDocument;
	const root = submit.closest('.ans-videoquiz');
	const isAlive = () => (root ?? submit).isConnected;
	const visible = (id: string) => {
		const el = doc.getElementById(id);
		return (
			!!el &&
			el.getClientRects().length > 0 &&
			el.ownerDocument.defaultView?.getComputedStyle(el).visibility === 'visible'
		);
	};

	// 等待平台异步判分结果，最长 10 秒
	const deadline = Date.now() + 10000;
	let state: 'has' | 'not' | 'notBack' | '' = '';
	while (Date.now() < deadline && isAlive()) {
		if (visible('spanNotBack')) {
			state = 'notBack';
			break;
		}
		if (visible('spanNot')) {
			state = 'not';
			break;
		}
		if (visible('spanHas')) {
			state = 'has';
			break;
		}
		await $.sleep(500);
	}

	if (state === 'has') {
		$msgwc.success('视频题回答正确');
	} else if (state === 'not') {
		$msgwc.warn('视频题回答错误');
	} else if (state === 'notBack') {
		$msgwc.warn('视频题回答错误，平台要求回看后重试，请手动观看对应片段。');
	}

	// 点击“继续学习”关闭弹窗以恢复视频播放（答对答错都需关闭）
	const continueBtn = doc.getElementById('videoquiz-continue');
	if (isAlive() && continueBtn && visible('videoquiz-continue')) {
		continueBtn.click();
		await $.sleep(1000);
	}
}

/**
 * 检测视频是否被教师设置“未完成任务点前无法拖动或定位进度”的限制。
 * 该提示元素（.toolTipBox1）在受限视频的页面中始终存在于 DOM（默认 display:none），
 * 高倍速播放会被平台误判为拖动进度并触发进度重置，因此据此跳过倍速设置。
 */
function hasVideoSeekRestriction(doc: Document) {
	const tip = doc.querySelector<HTMLElement>('.toolTipBox1');
	return !!tip?.textContent?.includes('未完成任务点前无法拖动或定位进度');
}

/**
 * 任务点运行器
 */
const JobRunner = {
	/**
	 * 播放视频和音频
	 */
	async media(
		setting: {
			playbackRate: number;
			volume: number;
			videoQuizStrategy: VideoQuizStrategy;
		},
		doc: Document
	) {
		const { playbackRate = 1, volume = 0 } = setting;

		const media = await waitForMedia({ root: doc });

		// @ts-ignore
		const { videojs } = domSearch({ videojs: '#video,#audio' }, doc);

		if (!videojs || !media) {
			$console.error('视频检测不到，请尝试刷新或者手动切换下一章。');
			return;
		}

		// 检测平台限制：教师设置“未完成任务点前无法拖动或定位进度”时，
		// 超过 2 倍速会被判定为拖动进度导致进度重置（2 倍速及以下安全），因此跳过倍速设置。
		// 仅在开启视频内题目自动答题时才检测（未开启时页面不会出现 .toolTipBox1 提示元素）。
		const seekRestricted = setting.videoQuizStrategy === 'normal' && hasVideoSeekRestriction(doc);
		if (seekRestricted && playbackRate > 2) {
			$msgwc.warn(
				'检测到该视频教师已设置限制：未完成任务点前无法拖动或定位进度。超过 2 倍速会被判定为拖动进度并重置进度，本次播放将跳过倍速设置。'
			);
		}
		const applyPlaybackRate = () => {
			// 受限视频仅在超过 2 倍速时才跳过（2 倍速及以下不会触发平台判定）
			if (!seekRestricted || playbackRate <= 2) media.playbackRate = playbackRate;
		};

		state.study.videojs = videojs;
		// @ts-ignore
		top.currentMedia = media;

		// 固定视频进度
		fixedVideoProgress();

		// 随机作答视频内题目
		if (setting.videoQuizStrategy === 'random') {
			const loop = async () => {
				const submitBtn = () => doc.querySelector<HTMLElement>('#videoquiz-submit');
				if (submitBtn()) {
					const list = Array.from(doc.querySelectorAll<HTMLElement>('.ans-videoquiz-opt label'));
					const answer = list[Math.floor(Math.random() * list.length)];
					answer?.click();
					submitBtn()?.click();
					await $.sleep(3000);
					// 隐藏视频内题目元素
					const container = doc.querySelector<HTMLElement>('#video .ans-videoquiz');
					const components = Array.from(doc.querySelectorAll<HTMLElement>('.x-component-default'));
					if (container) {
						container.remove();
					}
					if (components.length) {
						for (const com of components) {
							com.style.display = 'none';
						}
					}
				}
				await $.sleep(3000);
				await loop();
			};
			loop();
		}

		/**
		 * 视频播放
		 */
		let quizInterval: ReturnType<typeof setInterval> | undefined;
		let active = true;
		let searching = false;
		const handled = new Set<string>();
		if (setting.videoQuizStrategy === 'normal') {
			quizInterval = setInterval(async () => {
				const submit = getVideoQuizSubmit(doc);
				if (!active || !media.isConnected || searching) return;
				if (!submit) {
					// 提交按钮不可见但“继续学习”可见：弹题已作答（含进入页面时即处于已答状态）
					// 而弹窗未关闭的情况，自动点击“继续学习”关闭弹窗恢复播放
					const continueBtn = getVideoQuizContinue(doc);
					if (continueBtn) {
						continueBtn.click();
						$msgwc.info('检测到已作答的视频题弹窗，已自动点击“继续学习”。');
					}
					return;
				}
				if (submit.matches(':disabled, [aria-disabled="true"]')) return;
				const isCurrent = () => active && media.isConnected && getVideoQuizSubmit(doc) === submit;
				searching = true;
				try {
					await answerVideoQuiz(submit, handled, isCurrent);
				} catch {
					if (isCurrent()) $message.warn('视频题搜题失败，请手动作答。');
				} finally {
					searching = false;
				}
			}, 1000);
		}
		return new Promise<void>((resolve, reject) => {
			// 检测视频
			const reloadInterval = setInterval(() => {
				const errorDiv = $qs(doc, '.vjs-modal-dialog-content');
				if (
					['视频文件损坏', '网络错误导致视频下载中途失败', '视频因格式不支持', '网络的问题无法加载'].some((s) =>
						errorDiv?.innerText.includes(s)
					)
				) {
					$msgwc.error('检测到视频加载失败，即将跳过视频。');
					setTimeout(() => {
						clearInterval(reloadInterval);
						resolve();
					}, 3000);
				}
			}, 3000);

			const playFunction = async () => {
				if (setting.videoQuizStrategy === 'normal' && getVideoQuizSubmit(doc)) return;
				// 这里先判断，再检测，否则后续添加多个 await 会导致视频启动等待时间过长，导致用户误认为脚本失效
				if (hasFaceRecognition()) await waitForFaceRecognition();
				if (hasNewFaceRecognition()) await waitForNewFaceRecognition();
				if (media.ended === false) {
					await $.sleep(1000);
					if (setting.videoQuizStrategy === 'normal' && getVideoQuizSubmit(doc)) return;
					media.play();
					applyPlaybackRate();
				}
			};

			media.addEventListener('pause', playFunction);

			media.addEventListener('ended', () => {
				media.removeEventListener('pause', playFunction);
				$console.log('视频播放完毕');
				clearInterval(reloadInterval);
				resolve();
			});

			$console.log('视频开始播放');
			media.volume = volume;

			// 重置视频进度
			media.currentTime = 0;

			// 使用 setTimeout 解决 The play() request was interrupted by a call to pause() 问题
			setTimeout(() => {
				playMedia(() => media.play())
					.then(() => {
						applyPlaybackRate();
					})
					.catch(reject);
			}, 200);
		}).finally(() => {
			active = false;
			clearInterval(quizInterval);
		});
	},
	/**
	 * 阅读，PPT
	 */
	async read(win: Window & { finishJob?: Function }) {
		const finishJob = win.finishJob;
		if (finishJob) finishJob();
		await $.sleep(3000);
	},
	/**
	 * 时间阅读
	 */
	async timereader(iframe: HTMLIFrameElement) {
		const src = iframe.getAttribute('src')?.toString() || '';
		const timing = src ? parseInt(new URL(src).searchParams.get('timing')?.toString() || '60') : 60;
		$message.info({
			content: `正在学习长时阅读任务，请稍等，不要切换..（预计${(timing + 3) * 3}秒）`,
			duration: (timing + 3) * 3
		});
		// 这里依靠 onactive 第一个跨域处理程序，等待处理后继续即可
		// 一共有三步，第一步等待timing，然后切换正文页，然后是封底页，最后点击一次PPT文档切换界面，即可完成任务
		await $.sleep((timing + 3) * 3 * 1000);
		$message.success('长时阅读任务完成！');
		await $.sleep(5000);
	},
	/**
	 * 章节测验
	 */
	async chapter(
		frame: HTMLIFrameElement,
		{
			answererWrappers,
			period,
			upload,
			thread,
			stopSecondWhenFinish,
			redundanceWordsText,
			answerSeparators
		}: CommonWorkOptions
	) {
		const readiness = inspectAIWorkConfiguration({ answererWrappers: answererWrappers || [], thread });
		if (!readiness.ready) {
			return $message.warn({ content: readiness.error, duration: 0 });
		}

		const visual_state = BackgroundProject.scripts.render.cfg.visual;
		const frameWindow = frame.contentWindow;

		// 章节测试题目位于 iframe 文档内，加密文字元素也在其中；
		// 必须先等待该文档字体解密完成，再广播状态/获取题目元素，否则第一题会以密文搜题导致乱码
		await ensureCxFontDecrypted(frameWindow!.document);

		/**
		 * 等待章节测试题目区域内的资源加载完毕（图片/视频/音频），加载失败的资源重试一次；
		 * 图片连线题与图片题的搜题依赖图片内容，资源未就绪就开始搜题会拿不到内容。
		 * 超时（全局设置-高级设置-资源等待超时，默认 60 秒）则直接退出自动答题。
		 */
		const resourceWaitTimeout = (Number(CommonProject.scripts.settings.cfg.resourceWaitTimeout) || 60) * 1000;
		const resourceCount = countQuestionResources(frameWindow!.document);
		if (resourceCount > 2) {
			$msgwc.info({
				content: `检测到 ${resourceCount} 个文件资源，正在等待加载（最长 ${resourceWaitTimeout / 1000} 秒）...`,
				duration: 5
			});
		}
		try {
			await waitForQuestionResources(frameWindow!.document, resourceWaitTimeout);
		} catch (err) {
			const msg = String(err instanceof Error ? err.message : err) + '，已退出自动答题，请检查网络后重试。';
			$console.error(msg);
			$message.error({ content: msg, duration: 0 });
			return;
		}

		// 章节测试未使用 commonWork，这里手动触发状态更新
		CommonEvents.emitWorkerStateChange('start');

		const { TiMu } = domSearchAll({ TiMu: '.TiMu' }, frameWindow!.document);

		// 最大化面板
		CORSUtils.panelNormal();
		CommonProject.scripts.workResults.methods.init();
		// 固定显示答题结果面板
		CORSUtils.pinWorkPanel();

		const chapterTestTaskQuestionTitleTransform = (
			titles: (HTMLElement | undefined)[],
			root?: HTMLElement
		): { text: string; images: string[] } => {
			const images: string[] = [];
			const removed = removeRedundantWords(
				titles
					.map((t) => {
						if (!t) return '';

						const commonEl = t.cloneNode(true) as HTMLElement;

						// 录音、音频题目优化：
						commonEl.querySelectorAll<HTMLIFrameElement>('iframe.ans-insertaudio-module').forEach((el) => {
							el.textContent += `[audio](${el.src || el.getAttribute('src')})`;
						});

						// 视频题优化
						commonEl.querySelectorAll<HTMLIFrameElement>('iframe.attach-iframe').forEach((el) => {
							const objectId = el.getAttribute('objectid');
							const filename = el.getAttribute('filename');
							el.textContent += `[${el.getAttribute('filetype')}](${
								location.origin
							}/mooc-ans/ueditorupload/read?objectId=${objectId}&fileOriName=${filename})`;
						});

						// 共用选项题优化
						commonEl.querySelectorAll('.drag-blank-fill').forEach((el) => {
							el.textContent += '_____';
						});

						// 图片题优化
						const extracted = extractTextWithImages(commonEl);
						images.push(...extracted.images);

						return extracted.text;
					})
					.join('\n'),
				redundanceWordsText.split('\n')
			);

			const text = removed
				.trim()
				/** 超星旧版作业题目冗余数据 */
				.replace(/^\d+[。、.]/, '')
				.replace(/（\d+\.\d+分）/, '')
				.replace(/\(..题, \d+?分\)/, '')
				.replace(/\(..题, \d+\.\d+分\)/, '')
				.replace(/[[(【（](..题|名词解释|完形填空|阅读理解)[\])】）]/, '')
				/** 测评题的作答限制不属于题干，残留会污染题库与 AI 匹配 */
				.replace(/最多选\s*\d+\s*项/g, '')
				.trim();
			/** 题组子题题干单独拼入：题组标题只有作答指令，不含各小题题目 */
			const stems = root ? collectGroupSubQuestionStems(root, images) : '';
			return { text: stems ? text + '\n' + stems : text, images };
		};
		/** 仅供 simplifyWorkResult 等只需文本的调用方使用 */
		const chapterTestTaskQuestionTitleText = (titles: (HTMLElement | undefined)[], root?: HTMLElement) =>
			chapterTestTaskQuestionTitleTransform(titles, root).text;

		/** 新建答题器 */
		const worker = new OCSWorker({
			root: TiMu,
			elements: {
				title: [
					(root) => $qs(root, '.Zy_TItle .clearfix'),
					// /** 连线题第一组 */
					(root) => $qs(root, '.firstUlList'),
					// /** 连线题第二组 */
					(root) => $qs(root, '.secondUlList'),
					// 共用选项题：
					(root) => $qs(root, '.commonTm ul.mark_letter')
				],
				/**
				 * 兼容各种选项
				 *
				 * ul li .after 单选多选
				 * ul li label:not(.after) 判断题
				 * ul li textarea 填空题
				 */
				options: (root) =>
					$qsa(
						root,
						root.querySelector('.blankItemDiv .InpDIV')
							? 'ul li .after,ul .InpDIV,ul li label:not(.before)'
							: 'ul li .after,ul li textarea,ul textarea,ul li label:not(.before)'
					),
				type: 'input[id^="answertype"]',
				lineSelectBox: '.thirdUlList .dept_select',
				commonOptionsSelectBoxs: '.commonTm .B-answerCon',
				/** 题组子题（听力题 19 / 阅读理解 15），每个子题一个选项组 */
				listeningItems: '.readComprehensionQues .readCompreHensionItem'
			},
			thread: thread ?? 1,
			answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
			/**
			 * 默认搜题方法构造器。
			 *
			 * 听力题额外并发一层子题级 AI 搜题：组级搜题把整组子题拼成一份，AI 侧不认识
			 * listening 题型必然返回 uncertain，子题级请求才能让有题干的子题拿到答案。
			 */
			answerer: (() => {
				const answerer = createCommonAnswerer({
					titleTransform: (elements, ctx) => chapterTestTaskQuestionTitleTransform(elements.title, ctx?.root),
					bankMatch: (ctx, infos) => {
						if (String(ctx.type) === 'common_options') {
							const boxes = ctx.elements.commonOptionsSelectBoxs;
							return matchBankSelections(
								infos,
								boxes.length,
								(answer, index) => !!getCXSharedOption(boxes[index], answer),
								true
							);
						}
						if (String(ctx.type) === 'listening' || String(ctx.type) === 'reader') {
							const items = (ctx.elements.listeningItems || []) as HTMLElement[];
							return matchBankSelections(infos, items.length, (answer, index) => {
								const item = items[index];
								/** 判断题子题：答案按语义解析（字母 / data 锚点 / 选项文本） */
								if (isGroupJudgementItem(item)) return !!getGroupJudgementChoice(item, answer);
								const letters = getGroupOptionLetters(answer);
								const { options } = getGroupItemOptions(item);
								return letters.length > 0 && letters.every((letter) => options.has(letter));
							});
						}
						if (String(ctx.type) !== 'line') return;
						const boxes = ctx.elements.lineSelectBox;
						/** 与作答同一套解析：题库带 `1-B` 前缀或 `[图片N]` 占位符时不再被提前过滤 */
						const secondGroupImages = $qsa<HTMLImageElement>(ctx.root, '.secondUlList img').map((img) => img.src);
						return matchBankSelections(
							infos,
							boxes?.length || 0,
							(answer, index) => {
								if (!boxes[index]) return false;
								const letter = resolveCxLineAnswer(ctx.elements.title, secondGroupImages, answer);
								return (
									!!letter &&
									$qsa(boxes[index], 'option[value]').some((option) => option.getAttribute('value') === letter)
								);
							},
							true
						);
					},
					optionsTransform: (elements, ctx) => {
						const type = getQuestionType(readCXQuestionTypeCode(elements.type as HTMLInputElement[])) || 'unknown';
						/** 测评题是自评问卷，题库/AI 沿用客观题契约：限选 1 项按单选，否则按多选 */
						ctx.type = (
							type === 'evaluation' ? (getEvaluationSelectLimit(ctx.root) > 1 ? 'multiple' : 'single') : type
						) as any;
						if (type === 'completion') return '';
						/** 题组子题选项按小题分组，避免题库与 AI 把所有小题选项混成一份 */
						if (type === 'listening' || type === 'reader') {
							const groupImages: string[] = [];
							const groupText = buildGroupOptionsText(
								(ctx.elements.listeningItems ?? []) as HTMLElement[],
								groupImages
							);
							if (groupText) return { text: groupText, images: groupImages };
						}
						const optResults = (ctx.elements.options ?? []).filter(Boolean).map((o: any) => extractTextWithImages(o));
						return {
							text: optResults.map((r) => r.text).join('\n'),
							images: optResults.flatMap((r) => r.images),
							items: optResults
						};
					},
					answererWrappers,
					period
				});
				return async (elements: any, ctx: WorkContext<any>) => {
					const infos = await answerer(elements, ctx);
					const kind =
						String(ctx.type) === 'reader' ? 'reader' : String(ctx.type) === 'listening' ? 'listening' : undefined;
					if (!kind) return infos;
					const items = (ctx.elements.listeningItems || []) as HTMLElement[];
					if (items.length === 0) return infos;
					/** 阅读理解必须带上材料原文，否则子题脱离原文基本答不出 */
					const passage = kind === 'reader' ? getGroupPassage(ctx.root) : { text: '', images: [] };
					const subInfos = await searchGroupSubAnswers(items, ctx, answererWrappers || [], kind, passage);
					return [...infos, ...subInfos];
				};
			})(),

			work: async (ctx) => {
				const { elements, searchInfos } = ctx;
				const typeCode = readCXQuestionTypeCode(elements.type as HTMLInputElement[]);
				/**
				 * 隐藏题型框读不出题型码时回退题根 `.TiMu` 自身的 data 属性（真机两者一致，均为 11 / 15）。
				 * 仅作防御：隐藏框可读时不生效，不改变既有题型映射与告警文案。
				 */
				const rootCode = ctx.root?.getAttribute('data')?.trim() ?? '';
				const type = getQuestionType(typeCode >= 0 ? typeCode : /^\d+$/.test(rootCode) ? Number(rootCode) : typeCode);

				if (type && (type === 'completion' || type === 'multiple' || type === 'judgement' || type === 'single')) {
					const resolver = createDefaultQuestionResolver(ctx, (o) => extractTextWithImages(o).text)[type];

					const handler: DefaultWork<any>['handler'] = (type, answer, option, ctx) => {
						if (type === 'judgement' || type === 'single' || type === 'multiple') {
							// 检查是否已经选择
							const checked =
								option?.parentElement?.querySelector('label input')?.getAttribute('checked') === 'checked' ||
								// 适配2023/9月最新版本
								option?.parentElement?.getAttribute('aria-checked') === 'true' ||
								// 适配2023/9月最新版本（阅读理解里）
								!!option?.parentElement?.querySelector('.check_answer');
							if (checked) {
								// 跳过
							} else {
								option?.click();
							}
						} else if (type === 'completion' && answer.trim()) {
							const formatted = formatCompletionAnswer(answer);
							const text = option?.parentElement?.querySelector('textarea');
							const textareaFrame = option?.parentElement?.querySelector('iframe');
							// 26年下半年新版单行填空题
							if (option?.matches('.InpDIV')) {
								option.textContent = formatted;
								option.dispatchEvent(new Event('input', { bubbles: true }));
							}
							if (text) {
								text.value = formatted;
							}
							if (textareaFrame?.contentDocument) {
								textareaFrame.contentDocument.body.textContent = formatted;
							}
							if (option?.parentElement?.parentElement) {
								/** 如果存在保存按钮则点击 */
								$qs(option.parentElement.parentElement, '[onclick*=saveQuestion]')?.click();
							}
						}
					};

					return await resolver(searchInfos, elements.options as HTMLElement[], handler);
				}
				// 连线题自定义处理（11）：新版下拉连线题，答案解析与写入校验统一交给 lineHandle
				else if (type && type === 'line') {
					return await lineHandle(searchInfos, ctx);
				}
				// 共用选项题目
				else if (type && type === 'common_options') {
					for (const info of searchInfos) {
						for (const { answer: ans } of info.results) {
							const splited_ans = splitAnswer(ans);
							console.log(splited_ans, elements.commonOptionsSelectBoxs);
							if (splited_ans.length !== 0 && elements.commonOptionsSelectBoxs.length === splited_ans.length) {
								if (
									(info.ai || info.ensemble) &&
									!elements.commonOptionsSelectBoxs.every((box, index) => getCXSharedOption(box, splited_ans[index]))
								)
									continue;
								//  选择答案
								for (let index = 0; index < elements.commonOptionsSelectBoxs.length; index++) {
									const box = elements.commonOptionsSelectBoxs[index];
									if (splited_ans[index]) {
										// label列表全是ABCD的选择格子
										const label = Array.from(box.querySelectorAll<HTMLElement>('label .num_option')).at(
											getOrderByChar(splited_ans[index])
										);
										// 已被选择
										if (label?.classList.contains('check_answer')) {
											continue;
										}
										label?.click();
										await $.sleep(200);
									}
								}
								return { finish: true };
							}
						}
					}
					return { finish: false };
				}
				// 测评题（21）：li.Hover + jQuery attr('checked') 的切换语义，必须走专用写入
				else if (type === 'evaluation') {
					return await evaluationHandle(searchInfos, ctx.root, ctx);
				}
				// 题组（听力题 19 / 阅读理解 15）：子题选项只能通过页面 addChoice 写入，不能复用 saveSingleSelect
				// 仅在确认为题组且存在题组结构时处理，其余情况保持原有「无法识别题型」行为
				else if ((type === 'listening' || type === 'reader') && elements.listeningItems?.length) {
					return groupHandle(
						searchInfos,
						elements.listeningItems as HTMLElement[],
						ctx.answerSeparators,
						type === 'reader' ? 'reader' : 'listening'
					);
				}

				/**
				 * 题根 data 标明是连线题、但下拉框形态与已采集结构不符：
				 * 给出明确告警，不静默当作未识别题型。
				 */
				if (/^\d+$/.test(rootCode) && getQuestionType(Number(rootCode)) === 'line') {
					const msg = '连线题下拉框形态与已采集结构不符，本题未作答。';
					$console.warn(msg);
					$message.warn({ content: msg, duration: 0 });
					return { finish: false, error: msg };
				}

				/** 题型码无法映射时显式提示，取代原先的静默 finish:false */
				const code = readCXQuestionTypeCode(elements.type as HTMLInputElement[]);
				warnUnknownCXQuestionType(code);
				return { finish: false };
			},

			/** 元素准备完毕后回调（仅一次）：填充全部题目，面板立即显示全部题目 */
			async onResultsInit(_curr, _index, res) {
				await CommonProject.scripts.workResults.methods.fillAll(
					res.map((r, i) => simplifyWorkResult(r, (titles) => chapterTestTaskQuestionTitleText(titles, r.ctx?.root), i))
				);
			},

			/** 完成答题后 */
			async onResultsUpdate(curr, index, res) {
				await CommonProject.scripts.workResults.methods.update(
					index,
					simplifyWorkResult(curr, (titles) => chapterTestTaskQuestionTitleText(titles, curr.ctx?.root), index)
				);

				// 没有完成时随机作答
				if (
					curr.result?.finish === false &&
					curr.resolved === true &&
					!curr.ctx?.searchInfos.some((info) => info.ensemble)
				) {
					const options = curr.ctx?.elements?.options || [];

					const type = getQuestionType(readCXQuestionTypeCode(curr.ctx?.elements?.type as HTMLInputElement[]));

					const commonSetting = CommonProject.scripts.settings.cfg;

					if (
						commonSetting['randomWork-choice'] &&
						(type === 'judgement' || type === 'single' || type === 'multiple')
					) {
						$console.log('正在随机作答');

						const option = options[Math.floor(Math.random() * options.length)];
						// @ts-ignore 随机选择选项
						option?.parentElement?.querySelector('a,label')?.click();
					} else if (commonSetting['randomWork-complete'] && type === 'completion') {
						$console.log('正在随机作答');

						// 随机填写答案
						for (const option of options) {
							const textarea = option?.parentElement?.querySelector('textarea');
							const completeTexts = commonSetting['randomWork-completeTexts-textarea'].split('\n').filter(Boolean);
							const text = completeTexts[Math.floor(Math.random() * completeTexts.length)];
							const textareaFrame = option?.parentElement?.querySelector('iframe');

							if (text) {
								if (textarea) {
									textarea.value = text;
								}
								if (textareaFrame?.contentDocument) {
									textareaFrame.contentDocument.body.innerHTML = text;
								}
							} else {
								$console.error('请设置随机填空的文案');
							}

							await $.sleep(500);
						}
					}
				}
			},
			async onElementSearched(elements) {
				const type = getQuestionType(readCXQuestionTypeCode(elements.type as HTMLInputElement[]));

				/** 判断题转换成文字，以便于答题程序判断 */
				if (type === 'judgement') {
					elements.options = elements.options || [];
					elements.options.forEach((option) => {
						if (!option) return;
						const opt = option?.textContent?.trim() || '';
						if (opt.includes('对') || opt.includes('错')) {
							// 2023/8/5日后超星已修复判断题，将图片修改成文字，如果已经有对错的文本，则不需要再转换
						}
						// 如果是英语的对错题目，他是一个英文单词 True,False
						else if (opt === 'True') {
							option.textContent = '√';
						} else if (opt === 'False') {
							option.textContent = 'x';
						}
						// 支持香港地区的繁体字
						else if (opt === '對') {
							option.textContent = '√';
						} else if (opt === '錯') {
							option.textContent = 'x';
						} else {
							const ri = option.querySelector('.ri');
							const span = document.createElement('span');
							span.innerText = ri ? '√' : '×';
							option.appendChild(span);
						}
					});
				}
			}
		});

		const onChapterClose = () => CommonEvents.emitWorkerStateChange('close');
		worker.once('close', onChapterClose);
		try {
			const results = await worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
			if (!(await waitForWorkerActive(worker))) return;

			const msg = `答题完成，将等待 ${stopSecondWhenFinish} 秒后进行保存或提交。`;
			$console.info(msg);
			$message.info({ content: msg, duration: stopSecondWhenFinish });
			await $.sleep(stopSecondWhenFinish * 1000);
			if (!(await waitForWorkerActive(worker))) return;

			// 处理提交
			await worker.uploadHandler({
				type: upload,
				results,
				async callback(finishedRate, uploadable) {
					const msg = `完成率 ${finishedRate.toFixed(2)}% :  ${uploadable ? '3秒后将自动提交' : '3秒后将自动保存'} `;
					$console.info(msg);
					$message.success({ content: msg, duration: 3 });

					await $.sleep(3000);
					if (!(await waitForWorkerActive(worker))) return;

					if (uploadable) {
						// @ts-ignore 提交
						frameWindow.btnBlueSubmit();

						await $.sleep(3000);
						if (!(await waitForWorkerActive(worker))) return;
						/** 确定按钮 */
						// @ts-ignore 确定
						frameWindow.submitCheckTimes();
						// @ts-ignore 2024/4 更新后上方函数无法关闭弹窗，需要手动关闭确定弹窗
						top.$('#workpop').hide();
					} else {
						// @ts-ignore 禁止弹窗
						frameWindow.alert = () => {};
						// @ts-ignore 暂时保存
						frameWindow.noSubmit?.();
					}
				}
			});

			if (!(await waitForWorkerActive(worker))) return;
			// 还原尺寸状态
			if (visual_state === 'minimize' && BackgroundProject.scripts.render.cfg.visual !== 'minimize') {
				CORSUtils.panelMinimize();
			}

			worker.removeListener('close', onChapterClose);
			worker.emit('done');
			// 保存或提交阶段也属于任务生命周期，完成后才开放结果操作。
			CommonEvents.emitWorkerStateChange('done');
		} catch (error) {
			if (!worker.isClose) CommonEvents.emitWorkerStateChange('close');
			throw error;
		} finally {
			worker.removeListener('close', onChapterClose);
		}
	},
	/**
	 * 带音频的PPT
	 */
	async readPPTWithAudio(win: Window & { swiperNext?: Function }) {
		// 关闭音视频声音
		$qsa<HTMLAudioElement>(win.document, 'audio').forEach((audio) => {
			audio.addEventListener('play', () => {
				audio.muted = true;
			});
		});

		// 阅读PPT
		const len = $qsa(win.document, '.swiper-container .swiper-slide').length;
		for (let index = 0; index < len; index++) {
			win.swiperNext?.();
			await $.sleep(1000);
		}
		await $.sleep(3000);
	},
	/**
	 * 链接任务点
	 */
	async hyperlink(a: HTMLElement) {
		// 修改点击事件，防止出现弹窗
		const _click = a.onclick;
		a.onclick = () => false;
		// 点击完成
		a.click();
		// 还原点击事件
		a.onclick = _click;
		await $.sleep(3000);
	}
};

function getCXSharedOption(box: HTMLElement, answer: string): HTMLElement | undefined {
	const letter = answer.trim();
	const index = letter.length === 1 ? getOrderByChar(letter) : -1;
	return index < 0 ? undefined : box.querySelectorAll<HTMLElement>('label .num_option')[index];
}

/* ───────────────────────── 连线题（题型码 11，章节测验新版下拉连线题） ───────────────────────── */

/**
 * 连线题作用域：真机结构为 .TiMu > div#connLine_<id>.matching > ul.firstUlList / ul.secondUlList / ul.thirdUlList。
 * 一道题只有一个连线容器；取第一个容器可避免同一题内出现多个连线块时把答案写串。
 */
function getCxLineScope(root: HTMLElement | undefined): HTMLElement | undefined {
	if (!root) return undefined;
	return $qs<HTMLElement>(root, 'div[id^="connLine_"]') ?? root;
}

/** 连线题下拉框：.thirdUlList > li.lineOption[index] > select.dept_select */
function getCxLineSelects(scope: HTMLElement | undefined): HTMLSelectElement[] {
	if (!scope) return [];
	return $qsa<HTMLSelectElement>(scope, '.thirdUlList select.dept_select').filter(
		(select) => select.options.length > 0 && Array.from(select.options).some((option) => !!option.value)
	);
}

/**
 * 连线题图片答案解析：将单个连线答案项转换为第二组选项字母（A、B、...）。
 *
 * 图片连线题中 AI/题库答案为 `1-[图片2]` 形式，[图片N] 是搜题 env 的图片编号，
 * 其顺序与 titleTransform 按 titles 元素顺序收集的图片一致。
 * 该编号对应的图片若在第二组（右侧列表）中，其位置即字母序号。
 * 纯字母答案（`B`、`1-B`）去除行号前缀后直接返回字母。
 *
 * @param titleElements     该题的 titles 元素数组（与 titleTransform 输入一致）
 * @param secondGroupImages 第二组图片按文档顺序的 URL 列表（对应字母 A、B、...）
 * @param raw               splitAnswer 拆分后的单项答案
 * @returns 选项字母；无法解析时返回 undefined
 */
export function resolveCxLineAnswer(
	titleElements: (HTMLElement | null | undefined)[] | undefined,
	secondGroupImages: string[],
	raw: string
): string | undefined {
	// 去除行号前缀（`1-`、`1、`、`1.`、`1 -`）
	const body = String(raw ?? '')
		.replace(/^\s*\d+\s*[-—–、.:：]?\s*/, '')
		.trim();
	if (!body) return undefined;

	const imgMatch = body.match(/\[图片(\d+)\]/);
	if (imgMatch) {
		// 与 titleTransform 收集顺序一致：按 titles 元素顺序遍历图片
		const orderedImages = (titleElements ?? [])
			.filter((t): t is HTMLElement => !!t)
			.flatMap((t) => Array.from(t.querySelectorAll('img')).map((img) => img.src));
		const url = orderedImages[parseInt(imgMatch[1], 10) - 1];
		const letterIndex = url ? secondGroupImages.indexOf(url) : -1;
		return letterIndex === -1 ? undefined : String.fromCharCode(65 + letterIndex);
	}

	// 答案直接给出图片 URL：同样按该图在第二组中的位置映射字母
	const urlMatch = body.match(/https?:\/\/\S+\.(?:png|jpe?g|gif|bmp|webp|svg)(?:\?\S*)?/i);
	if (urlMatch) {
		const letterIndex = secondGroupImages.indexOf(urlMatch[0]);
		return letterIndex === -1 ? undefined : String.fromCharCode(65 + letterIndex);
	}

	// 字母答案（`B`、`1-B` 去除前缀后）
	return /^[A-Za-z]$/.test(body) ? body.toUpperCase() : undefined;
}

/**
 * 连线题答案候选组：把一条搜题结果拆成与下拉框数量一致的行序列。
 *
 * 依次尝试：AI 原生答案数组 → 配置分隔符拆分 → 默认分隔符拆分 → JSON 数组 →
 * 空白/逗号分隔 → 合并字母串按行数等分 → 多结果逐条对应。
 * 数量与下拉框数不一致的候选直接丢弃，避免把不匹配的答案写进页面。
 */
function collectCxLineAnswerGroups(info: SearchInformation, count: number, separators?: string[]): string[][] {
	const candidates: string[][] = [];

	/** AI 原生答案保持数组边界 */
	for (const result of info.results) {
		const data = result.extra_data as { ai_native?: boolean; answers?: unknown } | undefined;
		if (data?.ai_native && Array.isArray(data.answers) && data.answers.every((a) => typeof a === 'string')) {
			candidates.push(data.answers as string[]);
		}
	}

	for (const result of info.results) {
		const answer = String(result.answer ?? '').trim();
		if (!answer) continue;

		if (separators?.length) candidates.push(splitAnswer(answer, separators));
		candidates.push(splitAnswer(answer));

		/** JSON 数组答案（如 `["B","A"]`） */
		try {
			const parsed = JSON.parse(answer);
			if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) candidates.push(parsed);
		} catch {
			// 非 JSON 答案按分隔符拆分即可
		}

		/** 空白/逗号分隔（如 `1-B 2-A 3-D`）：逐项解析失败会被过滤 */
		const spaced = answer.split(/[\s,，、;；]+/).filter(Boolean);
		if (spaced.length > 1) candidates.push(spaced);

		/** 合并字母串（如 7 行答案返回 `BADCFGE`）：长度恰好等于行数才等分 */
		const letters = answer.replace(/\s+/g, '').toUpperCase();
		if (count > 1 && letters.length === count && /^[A-Z]+$/.test(letters)) {
			candidates.push([...letters]);
		}
	}

	if (info.results.length > 1) candidates.push(info.results.map((result) => String(result.answer ?? '')));

	const seen = new Set<string>();
	return candidates.filter((answers) => {
		if (answers.length !== count) return false;
		if (answers.some((answer) => !String(answer ?? '').trim())) return false;
		const key = answers.join('\u0000');
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/**
 * 写入一行连线答案。
 *
 * 页面收集器 getOneConnLineAnswer 按 `$(select).attr('value')` 取提交值：
 * 加载了 jquery-migrate 时读的是 select 的当前值（由选中态决定），未加载时读的是 value 属性。
 * 只改 option 的 selected 属性，在选中态已变脏（用户点过下拉框、页面 chosen 写过 option.selected）时
 * 不会再改变提交值，表现为「下拉框显示正确、实际提交答案没变」。
 * 因此必须同时覆盖：option 选中态、option 的 selected 属性、select 值属性、chosen 文本，并派发 change 事件。
 *
 * 不派发 chosen:updated：chosen 的 results_build 会把显示文本重置为占位符，反而覆盖我们写入的字母。
 */
function writeCxLineSelection(box: HTMLSelectElement, letter: string): boolean {
	const option = Array.from(box.options).find((item) => item.value === letter);
	if (!option) return false;

	Array.from(box.options).forEach((item) => {
		const selected = item === option;
		item.selected = selected;
		if (selected) item.setAttribute('selected', '');
		else item.removeAttribute('selected');
	});
	box.selectedIndex = option.index;
	box.value = letter;
	/** 未加载 jquery-migrate 时页面读的是属性，显式同步一份 */
	box.setAttribute('value', letter);

	const label = box.parentElement?.querySelector<HTMLElement>('.chosen-single span');
	if (label) label.textContent = letter;

	/** 事件必须取自元素所在文档（章节测验位于 iframe 内，与脚本沙盒不同 realm） */
	const EventCtor = box.ownerDocument?.defaultView?.Event;
	if (EventCtor) box.dispatchEvent(new EventCtor('change', { bubbles: true }));
	return true;
}

/**
 * 回读一行连线答案：select 当前值、select 值属性、option 选中态、chosen 文本都必须等于目标字母。
 *
 * 值属性也必须校验：未加载 jquery-migrate 时页面 `$(select).attr('value')` 读的就是这个属性，
 * 只改 option 属性与文本的旧实现在两种 jQuery 形态下都会「显示对、提交没变」。
 */
function verifyCxLineSelection(box: HTMLSelectElement, letter: string): boolean {
	if (box.value !== letter) return false;
	if ((box.getAttribute('value') ?? '') !== letter) return false;
	const selected = Array.from(box.options).filter((item) => item.selected);
	if (selected.length !== 1 || selected[0].value !== letter) return false;
	const label = box.parentElement?.querySelector<HTMLElement>('.chosen-single span');
	if (label && label.textContent?.trim() !== letter) return false;
	return true;
}

/**
 * 一行下拉框当前是否处于可提交状态：select 当前值、option 选中态、chosen 文本三者一致。
 *
 * 这里不校验 select 的值属性：真机未作答行的 <select> 本来就没有 value 属性，
 * 页面在加载 jquery-migrate 时读的是当前值；值属性只在脚本自己写入后由
 * {@link verifyCxLineSelection} 严格校验。
 */
function isCxLineRowConsistent(box: HTMLSelectElement): boolean {
	const value = box.value;
	if (!value) return false;
	const selected = Array.from(box.options).filter((item) => item.selected);
	if (selected.length !== 1 || selected[0].value !== value) return false;
	const label = box.parentElement?.querySelector<HTMLElement>('.chosen-single span');
	if (label && label.textContent?.trim() !== value) return false;
	return true;
}

/**
 * 一行下拉框是否仍处于页面默认选中态（选中首个选项）。
 *
 * 真机未作答的行表现为选中首项（服务端渲染默认值），已保存/手动选择过的行选中项与首项不同。
 * 随机兜底只补默认态的行，避免顶替已有答案。
 * 选中首项但由用户显式选过的情况无法与默认态区分，会被随机兜底覆盖，属已知边界。
 */
function isCxLineDefaultSelection(box: HTMLSelectElement): boolean {
	const first = box.options[0]?.value ?? '';
	if (!first || box.value !== first) return false;
	const selected = Array.from(box.options).filter((item) => item.selected);
	if (selected.length !== 1 || selected[0].value !== first) return false;
	const label = box.parentElement?.querySelector<HTMLElement>('.chosen-single span');
	if (label && label.textContent?.trim() !== first) return false;
	return true;
}

/**
 * 本次页面会话内已由脚本确认写入的连线行。
 * 随机兜底只补未被答案路径确认的行，避免重复运行（例如题库临时不可用）时顶替已写入的答案。
 */
const cxLineConfirmedSelects = new WeakSet<HTMLSelectElement>();

/**
 * 连线题处理器（章节测验新版下拉连线题）。
 *
 * 答案优先级：题库/AI 可解析答案 → 随机兜底。
 * 完成判定要求每一行「select 当前值 / option 选中态 / chosen 文本」三者一致；
 * 仍有行不一致时返回 finish:false 并告警，不误报完成。
 *
 * 注意：本函数只改下拉框，不写隐藏答案框——保存/提交时页面 setConnLineAnswer 会自行收集。
 */
async function lineHandle(searchInfos: SearchInformation[], ctx: WorkContext<any>) {
	const scope = getCxLineScope(ctx.root);
	const boxes = getCxLineSelects(scope);
	if (!scope || boxes.length === 0) {
		const msg = '连线题下拉框形态与已采集结构不符，本题未作答。';
		$console.warn(msg);
		$message.warn({ content: msg, duration: 0 });
		return { finish: false, error: msg };
	}

	/** 第二组图片按文档顺序对应字母 A、B、C...（图片连线题答案为 `1-[图片N]`） */
	const secondGroupImages = $qsa<HTMLImageElement>(scope, '.secondUlList img').map((img) => img.src);
	/** 逐行记录「已确认写入」，随机兜底只补未确认且仍是默认态的行 */
	const confirmed = boxes.map((box) => cxLineConfirmedSelects.has(box));

	for (const info of searchInfos) {
		for (const answers of collectCxLineAnswerGroups(info, boxes.length, ctx.answerSeparators)) {
			/** 先全部解析为第二组字母（支持图片占位符），全部可解析且都在该行真实选项内才执行写入 */
			const resolved = answers.map((answer) => resolveCxLineAnswer(ctx.elements?.title, secondGroupImages, answer));
			if (!resolved.every((letter): letter is string => !!letter)) continue;
			if (
				resolved.some((letter, index) => !Array.from(boxes[index].options).some((option) => option.value === letter))
			) {
				continue;
			}

			let applied = true;
			for (let index = 0; index < boxes.length; index++) {
				const letter = resolved[index];
				if (!writeCxLineSelection(boxes[index], letter)) {
					applied = false;
					continue;
				}
				await $.sleep(200);
				if (verifyCxLineSelection(boxes[index], letter)) {
					confirmed[index] = true;
					cxLineConfirmedSelects.add(boxes[index]);
				} else {
					applied = false;
				}
			}
			if (applied) return { finish: true };
			$console.warn('连线题答案写入后回读不一致，继续尝试其他答案来源。');
		}
	}

	/**
	 * 随机兜底：与听力/阅读题组一致，不受「随机选择」开关约束。
	 * 留空会让任务点无法完成、章节被判「无任务」而跳过；正确率无法保证。
	 * 只补「仍未被答案路径确认、且仍处于页面默认选中态」的行：
	 * 已有非默认选中项的行（用户手动选择或上次保存的答案）视为已有答案，不覆盖。
	 */
	const pending = boxes.filter((box, index) => !confirmed[index] && isCxLineDefaultSelection(box));
	if (pending.length) {
		$console.log('连线题未搜到可解析答案，正在随机作答');
		for (const box of pending) {
			const options = Array.from(box.options).filter((option) => !!option.value);
			if (options.length === 0) continue;
			const option = options[Math.floor(Math.random() * options.length)];
			if (!writeCxLineSelection(box, option.value)) continue;
			await $.sleep(200);
			if (verifyCxLineSelection(box, option.value)) cxLineConfirmedSelects.add(box);
		}
	}

	/** 写入必须真实生效才计入完成，避免误报 */
	if (boxes.every((box) => isCxLineRowConsistent(box))) return { finish: true };

	const msg = '连线题答案写入后回读不一致，本题未完成，请检查页面后重试。';
	$console.warn(msg);
	$message.warn({ content: msg, duration: 0 });
	return { finish: false, error: msg };
}

/* ───────────────────────── 章节测验题目资源等待（移植自上游 ocsjs 5.0） ───────────────────────── */

/**
 * 需要等待的题目资源选择器：
 * 仅统计 .TiMu 题目区域内、搜题实际依赖的超星资源——
 * 题目图片（/star3/origin）、附件视频（/attachment）、音频（/audioplay）。
 */
const QUESTION_RESOURCE_SELECTOR = [
	'img[src*="/star3/origin"]',
	'video[src*="/attachment"]',
	'audio[src*="/audioplay"]'
]
	.map((e) => `.TiMu ${e}`)
	.join(', ');

/**
 * 列出题目资源（有 src 且已挂载；选择器本身已带 src 条件，此处为防御性过滤）。
 * 仅统计当前文档直属资源：querySelectorAll 不会进入 iframe 的 contentDocument，
 * iframe 内部（如 ueditor 编辑器内容）的嵌套资源不参与计算。
 */
function listQuestionResources(doc: Document): HTMLElement[] {
	return Array.from(doc.querySelectorAll<HTMLElement>(QUESTION_RESOURCE_SELECTOR)).filter(
		(el) => el.isConnected && !!el.getAttribute('src')
	);
}

/** 统计题目资源数量 */
export function countQuestionResources(doc: Document): number {
	return listQuestionResources(doc).length;
}

/**
 * 章节测试资源等待：
 * - 等待题目区域内的图片/视频/音频资源加载完成后再开始答题（图片题/连线题依赖资源内容搜题）
 * - 某个资源加载失败时重试一次（重赋值 src / 调用 load() 触发重新加载），重试后仍失败则跳过、不阻塞整体
 * - 超过超时时间仍未完成时抛出错误，由调用方退出自动答题
 * - media 元素为 preload="none" 且尚未开始加载时跳过（不会主动加载，等下去只会超时）
 *
 * 注意：元素来自 iframe 文档（不同 realm），必须用 tagName 判断类型，不能用 instanceof。
 *
 * @param doc     题目所在文档（章节测试位于 iframe 内）
 * @param timeout 超时时间（毫秒），默认 60 秒
 */
export function waitForQuestionResources(doc: Document, timeout = 60 * 1000): Promise<void> {
	const resources = listQuestionResources(doc);
	if (resources.length === 0) {
		return Promise.resolve();
	}

	type State = 'pending' | 'loaded' | 'error';

	const stateOf = (el: HTMLElement): State => {
		const tag = el.tagName;
		if (tag === 'IMG') {
			const img = el as HTMLImageElement;
			return img.complete ? (img.naturalWidth > 0 ? 'loaded' : 'error') : 'pending';
		}
		if (tag === 'VIDEO' || tag === 'AUDIO') {
			const media = el as HTMLMediaElement;
			if (media.error) return 'error';
			return media.readyState >= 2 ? 'loaded' : 'pending';
		}
		if (tag === 'IFRAME') {
			// 跨域 iframe 读取不到内容状态（contentDocument 为 null），视为已加载，不做无谓等待
			const frame = el as HTMLIFrameElement;
			return frame.contentDocument
				? frame.contentDocument.readyState === 'complete'
					? 'loaded'
					: 'pending'
				: 'loaded';
		}
		return 'loaded';
	};

	const reload = (el: HTMLElement) => {
		try {
			const src = el.getAttribute('src') || '';
			if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') {
				(el as HTMLMediaElement).load();
			} else {
				// 先清空再赋值，强制浏览器重新发起请求
				el.setAttribute('src', '');
				el.setAttribute('src', src);
			}
		} catch {
			// 忽略重载异常
		}
	};

	/** 加载失败重试一次；重试后仍失败则跳过（不阻塞整体） */
	const retry = (el: HTMLElement, retried: boolean): Promise<void> => {
		const src = el.getAttribute('src');
		if (retried) {
			console.warn(`资源重试加载后仍失败，跳过：${src}`);
			return Promise.resolve();
		}
		console.warn(`资源加载失败，重试一次：${src}`);
		reload(el);
		return waitOne(el, true);
	};

	function waitOne(el: HTMLElement, retried: boolean): Promise<void> {
		const state = stateOf(el);
		// 加载/失败事件可能在监听前已触发，需优先判断当前状态
		if (state === 'loaded') return Promise.resolve();
		if (state === 'error') return retry(el, retried);
		return new Promise<void>((resolve) => {
			const isMedia = el.tagName === 'VIDEO' || el.tagName === 'AUDIO';
			const okEvent = isMedia ? 'loadeddata' : 'load';
			const cleanup = () => {
				el.removeEventListener(okEvent, onOk);
				el.removeEventListener('error', onError);
			};
			const onOk = () => {
				cleanup();
				resolve();
			};
			const onError = () => {
				cleanup();
				retry(el, retried).then(resolve);
			};
			el.addEventListener(okEvent, onOk);
			el.addEventListener('error', onError);
		});
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		Promise.all(
			resources
				// preload="none" 且未开始加载的媒体不会主动加载，跳过避免假超时
				.filter((el) => {
					const isMedia = el.tagName === 'VIDEO' || el.tagName === 'AUDIO';
					return !(isMedia && (el as HTMLMediaElement).preload === 'none' && (el as HTMLMediaElement).readyState === 0);
				})
				.map((el) => waitOne(el, false))
		).then(() => undefined),
		new Promise<never>((resolve, reject) => {
			// 资源先完成时必须清理定时器，避免挂着 pending 的定时器
			timer = setTimeout(() => reject(new Error(`题目资源加载超时（${timeout / 1000}秒）`)), timeout);
		})
	]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

/**
 * cx 题目类型 ：
 * 0 单选题
 * 1 多选题
 * 2 简答题
 * 3 判断题
 * 4 填空题
 * 5 名词解释
 * 6 论述题
 * 7 计算题
 * 8 其他题(大概率是填空题)
 * 9 分录题
 * 10 资料题
 * 11 连线题
 * 14 完形填空
 * 15 阅读理解
 * 19 听力题（题组结构与阅读理解一致，子题位于 .readComprehensionQues 内）
 * 20 共用选项题
 *
 * 注意：本函数会被测试用 AST 单独提取执行，必须保持自包含，不可依赖模块内其他导入。
 */
function getQuestionType(
	val: number
):
	| 'single'
	| 'multiple'
	| 'judgement'
	| 'completion'
	| 'line'
	| 'fill'
	| 'reader'
	| 'listening'
	| 'common_options'
	| 'evaluation'
	| undefined {
	return val === 0
		? 'single'
		: val === 1
		? 'multiple'
		: val === 3
		? 'judgement'
		: [2, 4, 5, 6, 7, 8, 9, 10].some((t) => t === val)
		? 'completion'
		: val === 11
		? 'line'
		: val === 14
		? 'fill'
		: val === 15
		? 'reader'
		: val === 19
		? 'listening'
		: val === 20
		? 'common_options'
		: val === 21
		? 'evaluation'
		: undefined;
}

/* ───────────────────────── 作业/考试整卷：页面骨架探测 ───────────────────────── */

/**
 * 整卷页面的骨架类型。
 *
 * - `legacy`：旧版整卷，题根 `.questionLi`，选项 `.answerBg .answer_p` / `.textDIV` / `.eidtDiv`，
 *   连线题 `.line_answer_ct .selectBox`，阅读理解 `.reading_answer`。
 * - `modern`：新版整卷「做作业」页（addStudentWorkNewWeb），题根 `div.singleQuesId > div.TiMu[data]`，
 *   结构与章节测验同构，题组子题位于 `.readComprehensionQues .readCompreHensionItem`。
 *
 * 真机采集（2026-12-15，`.scratch/probe-workApi.html`）中旧版选择器命中数全部为 0，
 * 因此必须按页面实际结构选骨架，两套并存、旧版行为不变。
 */
type CxExamLayout = 'legacy' | 'modern';

/**
 * 探测当前文档的整卷骨架。
 *
 * 新版优先：只要存在 `.singleQuesId` 包裹的 `.TiMu` 就按新版处理；
 * 旧版 `.questionLi` 仅在没有新版题根时生效，避免新版页面误走旧选择器（一道题都取不到）。
 */
function detectCxExamLayout(doc: Document = document): CxExamLayout {
	/** 新版标志：`.singleQuesId` 包裹的 `.TiMu`（真机采集结构） */
	if ($qs(doc, '.singleQuesId .TiMu')) return 'modern';
	/** 旧版标志：`.questionLi` 存在时不猜，避免新旧混合页误判 */
	if ($qs(doc, '.questionLi')) return 'legacy';
	/** 两者都没有但存在带题型码的 `.TiMu`：按新版处理（旧版选择器在此类页面命中数为 0） */
	return $qs(doc, '.TiMu[data]') ? 'modern' : 'legacy';
}

/**
 * 新版整卷的题目根：`.singleQuesId` 包裹的 `.TiMu`（题型码在 `.TiMu[data]` 与 `#answertype<id>` 上）。
 *
 * 用元素数组而非选择器：非预览模式（禁止整卷预览的逐题页）会在答题过程中切换题目，
 * 元素数组由 worker 每次 doWork 重新读取，页面重渲染后仍能取到当前题目。
 */
function getCxExamRoots(doc: Document, layout: CxExamLayout): HTMLElement[] {
	if (layout === 'legacy') return $qsa<HTMLElement>(doc, '.questionLi');
	const scoped = $qsa<HTMLElement>(doc, '.singleQuesId > .TiMu');
	return scoped.length ? scoped : $qsa<HTMLElement>(doc, '.TiMu[data]');
}

/**
 * 新版整卷的客观题选项：单选/多选/判断题的 `ul.Zy_ulTop > li`。
 *
 * 点击载体取 `li`（页面 `addChoice` / `addMultipleChoice` 绑定在 `li[onclick]` 上，
 * 只点 `a.after` 不会触发页面写入），字母锚点取 `span.num_option[data]` / `span.num_option_dx[data]`。
 * 填空题不在此列（走 {@link getCxExamBlankFields}）。
 */
function getCxExamChoiceOptions(root: HTMLElement | undefined) {
	const entries: { letter: string; li: HTMLElement; text: string }[] = [];
	if (!root) return entries;
	for (const li of $qsa<HTMLElement>(root, 'ul li')) {
		const span = $qs<HTMLElement>(li, 'span.num_option[data], span.num_option_dx[data]');
		if (!span) continue;
		/** 跳过题组子题：子题由 groupHandle 处理，混进客观题会把整组选项当成一道题 */
		if (li.closest('.readCompreHensionItem')) continue;
		const data = span.getAttribute('data')?.trim() ?? '';
		const text = span.textContent?.trim() ?? '';
		/** 字母优先取 span 文本：判断题选项的 data 是 true/false 语义锚点 */
		const letter = /^[A-Za-z]$/.test(text) ? text.toUpperCase() : data;
		if (!letter) continue;
		const textEl = $qs<HTMLElement>(li, 'a.after') ?? li;
		entries.push({ letter, li, text: extractTextWithImages(textEl).text.trim() });
	}
	return entries;
}

/** 新版整卷选项是否已被选中（addChoice 写 check_answer，addMultipleChoice 写 check_answer_dx） */
function isCxExamOptionSelected(li: HTMLElement | undefined) {
	if (!li) return false;
	return $qsa(li, '.num_option, .num_option_dx').some(
		(el) => el.classList.contains('check_answer') || el.classList.contains('check_answer_dx')
	);
}

/**
 * 新版整卷的填空题可写目标。
 *
 * 真机形态（2026-12-15 采集）：整卷填空题是 UEditor 富文本（`UE.getEditor("answerEditor<id><n>")`）
 * 或 textarea，答案由页面 `updateAllFillinBlanksData()` / `setClozeTextAnswer()` 在提交时收集。
 * 只认 UEditor 富文本（id 含 ueditor 或正文带 view 类名），避免把音频等无关 iframe 当成可写目标。
 */
function getCxExamBlankFields(root: HTMLElement | undefined) {
	const fields: { textarea?: HTMLTextAreaElement; editorBody?: HTMLElement }[] = [];
	if (!root) return fields;
	for (const textarea of $qsa<HTMLTextAreaElement>(root, 'textarea')) {
		if (textarea.closest('.readCompreHensionItem')) continue;
		fields.push({ textarea });
	}
	if (fields.length) return fields;
	for (const frame of $qsa<HTMLIFrameElement>(root, 'iframe')) {
		const body = frame.contentDocument?.body;
		if (!body) continue;
		if (!/ueditor/i.test(frame.id || '') && !body.classList.contains('view')) continue;
		fields.push({ editorBody: body });
	}
	return fields;
}

/** 填空题可写目标是否已有内容 */
function isCxExamBlankFilled(field: { textarea?: HTMLTextAreaElement; editorBody?: HTMLElement }) {
	if (field.textarea) return field.textarea.value.trim().length > 0;
	return !!field.editorBody && (field.editorBody.textContent || '').trim().length > 0;
}

/**
 * 整卷强制随机兜底（本次迭代的既定取舍）。
 *
 * 整卷提交校验比章节测验严：`type 0/1` 要求 `#answer<id>` 非空，`type 11/20` 要求 JSON 数组每项
 * `content` 非空（见整卷页 `saveWork` 前的校验），留空会直接卡住提交。
 * 因此整卷答不上时强制随机，不受「随机选择」开关约束；正确率无法保证。
 *
 * 只补「尚未写入」的题/子题：已有选中项的绝不覆盖，重复运行也不会顶替已写入的答案。
 */

/** 新版整卷客观题作答：解析器选中的选项 → 点击 li 触发页面写入，回读校验后计入完成 */
async function cxExamChoiceHandle(
	searchInfos: SearchInformation[],
	root: HTMLElement | undefined,
	ctx: WorkContext<any>,
	type: 'single' | 'multiple' | 'judgement'
) {
	const entries = getCxExamChoiceOptions(root);
	if (entries.length === 0) {
		const msg = '客观题选项形态与已采集结构不符，本题未作答。';
		$console.warn(msg);
		$message.warn({ content: msg, duration: 0 });
		return { finish: false, error: msg };
	}

	const optionEls = entries.map((entry) => entry.li);
	const byText = new Map(entries.map((entry) => [entry.text, entry]));

	/** 解析器可能回传真实选项元素，也可能回传由纯字母答案构造的临时文本节点 */
	const toEntry = (target: HTMLElement) => {
		const direct = entries.find((entry) => entry.li === target || entry.li.contains(target));
		if (direct) return direct;
		const text = extractTextWithImages(target).text.trim();
		if (byText.has(text)) return byText.get(text);
		/** 纯字母答案：按字母定位 */
		const letter = text.toUpperCase();
		return /^[A-Z]$/.test(letter) ? entries.find((entry) => entry.letter === letter) : undefined;
	};

	const picked: HTMLElement[] = [];
	const resolver = createDefaultQuestionResolver(ctx, (option) => extractTextWithImages(option).text)[type];
	const resolved = await resolver(searchInfos, optionEls, (_type, _answer, option) => {
		const entry = option ? toEntry(option) : undefined;
		if (entry && !picked.includes(entry.li)) picked.push(entry.li);
	});

	const click = async (li: HTMLElement) => {
		await ctx.waitUntilActive?.();
		/** addChoice / addMultipleChoice 是切换语义：已选中的目标不重复点击 */
		if (isCxExamOptionSelected(li)) return;
		li.click();
		await $.sleep(200);
	};

	/** 本题是否已有选中项：已有答案（用户手选或上一轮写入）时随机兜底不得顶替 */
	const hasAnySelected = () => optionEls.some((li) => isCxExamOptionSelected(li));

	if (resolved.finish && picked.length) {
		for (const li of picked) await click(li);
		if (picked.every((li) => isCxExamOptionSelected(li))) return { finish: true };
		$console.warn('客观题答案写入后回读不一致，继续尝试随机兜底。');
	}

	/** 已有选中项：视为已作答，不覆盖（重复运行幂等） */
	if (hasAnySelected()) {
		return { finish: true };
	}

	/**
	 * 强制随机兜底：整卷提交校验要求 `#answer<id>` 非空，留空会直接卡住提交，
	 * 因此不受「随机选择」开关约束。正确率无法保证。
	 */
	$console.log('整卷客观题未搜到可解析答案，正在随机作答');
	const randomLi = optionEls[Math.floor(Math.random() * optionEls.length)];
	await click(randomLi);
	if (isCxExamOptionSelected(randomLi)) return { finish: true };

	return { finish: false, error: '未获得可填入的答案。' };
}

/** 新版整卷填空题作答：textarea 与 UEditor 富文本都写，写后回读校验 */
async function cxExamBlankHandle(
	searchInfos: SearchInformation[],
	root: HTMLElement | undefined,
	ctx: WorkContext<any>
) {
	const fields = getCxExamBlankFields(root);
	if (fields.length === 0) {
		const msg = '填空题输入框形态与已采集结构不符，本题未作答。';
		$console.warn(msg);
		$message.warn({ content: msg, duration: 0 });
		return { finish: false, error: msg };
	}

	const write = async (index: number, text: string) => {
		const field = fields[index];
		if (!field) return false;
		await ctx.waitUntilActive?.();
		if (field.textarea) field.textarea.value = text;
		if (field.editorBody) field.editorBody.innerHTML = text;
		await $.sleep(200);
		return isCxExamBlankFilled(field);
	};

	const resolver = createDefaultQuestionResolver(ctx).completion;
	const resolved = await resolver(searchInfos, fields as unknown as HTMLElement[], () => {});
	if (resolved.finish && resolved.answers) {
		for (let index = 0; index < resolved.answers.length; index++)
			await write(index, String(resolved.answers[index] ?? ''));
		if (fields.every((field) => isCxExamBlankFilled(field))) return { finish: true };
	}

	/** 强制随机兜底：整卷填空留空同样会卡提交 */
	const randomTexts = String(CommonProject.scripts.settings.cfg['randomWork-completeTexts-textarea'] ?? '')
		.split('\n')
		.map((text) => text.trim())
		.filter(Boolean);
	if (randomTexts.length === 0) {
		$console.error('请设置随机填空的文案');
		return { finish: false, error: '未获得可填入的填空答案。' };
	}
	$console.log('整卷填空题未搜到可解析答案，正在随机作答');
	for (let index = 0; index < fields.length; index++) {
		if (isCxExamBlankFilled(fields[index])) continue;
		await write(index, randomTexts[Math.floor(Math.random() * randomTexts.length)]);
	}
	if (fields.every((field) => isCxExamBlankFilled(field))) return { finish: true };
	return { finish: false, error: '未获得可填入的填空答案。' };
}
/** 已提示过的未识别题型码，避免同一份试卷反复弹窗 */
const unknownCXQuestionTypeNotified = new Set<number>();

/**
 * 未识别题型的显式提示：原先静默返回 finish:false，完成率 0% 且用户无感知。
 * 每种题型码只弹一次气泡，逐题仍写日志。
 */
function warnUnknownCXQuestionType(code: number) {
	const msg = code < 0 ? '未找到题型字段，本题未作答。' : `未识别题型（answertype=${code}），本题未作答。`;
	$console.warn(msg);
	if (!unknownCXQuestionTypeNotified.has(code)) {
		unknownCXQuestionTypeNotified.add(code);
		$message.warn({ content: msg, duration: 0 });
	}
}

/**
 * 测评题（answertype=21）读取器。
 *
 * 真机形态（2026-12-16 采集，frame_content / jQuery 1.9.0）：
 *   div.TiMu.newTiMu[data="21"]
 *     > div.clearfix > ul.Zy_ulTop.w-top > li[prefunction=checkEvaluationSelectNum][onclick="addcheck(<id>)"][data=<id>]
 *       > label.fl.before > input[name="answercheck<id>"][type=checkbox][value=A]
 *       > a.fl.after  （选项文本，点击载体）
 *     > input#answer<id>      （隐藏答案框，addcheck 延迟 200ms 写入）
 *     > input#answertype<id>  （值 21）
 *     > input#selectNum<id>   （最多可选项数，值 1）
 *
 * 页面选中态是 li.Hover + jQuery attr("checked")，不是 check_answer / aria-checked；
 * 点击是切换语义，且 checkEvaluationSelectNum 会在已选满时拦截。
 */
/** 测评题选项字母 -> 选项 li（保持 DOM 顺序） */
function getEvaluationOptionEntries(root: HTMLElement | undefined) {
	const entries: { letter: string; li: HTMLElement; clickTarget: HTMLElement }[] = [];
	if (!root) return entries;
	for (const li of $qsa<HTMLElement>(root, 'li[data]')) {
		const input = $qs<HTMLInputElement>(li, 'input[type="checkbox"][name^="answercheck"]');
		const clickTarget = $qs<HTMLElement>(li, 'a.after');
		const letter = input?.value?.trim() || '';
		if (!input || !clickTarget || !/^[A-Z]$/.test(letter)) continue;
		entries.push({ letter, li, clickTarget });
	}
	return entries;
}

/** 是否具备已采集的测评题形态（整卷路径据此拒绝形态不符的题目，避免误填） */
function isEvaluationQuestionRoot(root: HTMLElement | undefined) {
	return getEvaluationOptionEntries(root).length > 0;
}

/** 测评题最多可选项数（#selectNum<id>，缺失或非法时按单选处理） */
function getEvaluationSelectLimit(root: HTMLElement | undefined) {
	const limit = Number($qs<HTMLInputElement>(root || document, 'input[id^="selectNum"]')?.value);
	return Number.isInteger(limit) && limit > 0 ? limit : 1;
}

/** 测评题隐藏答案框（#answer<id>，不含 answertype / answercheck） */
function getEvaluationAnswerInput(root: HTMLElement | undefined) {
	return $qs<HTMLInputElement>(
		root || document,
		'input[type="hidden"][id^="answer"]:not([id^="answertype"]):not([name^="answercheck"])'
	);
}

/** 选中判定：li.Hover 或 checkbox 的 checked 属性（不用会过期的 getAttribute） */
function isEvaluationOptionSelected(entry: { li: HTMLElement }) {
	if (entry.li.classList.contains('Hover')) return true;
	const input = $qs<HTMLInputElement>(entry.li, 'input[type="checkbox"][name^="answercheck"]');
	return !!input && input.checked;
}

/**
 * 测评题作答：题库 → AI → 随机兜底，与客观题同一套流程。
 *
 * 答案解析完全复用 {@link createDefaultQuestionResolver}（选项文本匹配 + 纯字母兜底 + AI 原生答案），
 * 这里只负责把「解析出的选项」翻译成测评题页面的点击协议：
 *   - 先取消需要取消的选项、再选中新选项，避免触发页面的「最多选 N 项」拦截；
 *   - 已选中的目标不重复点击（切换语义会把已选项取消）；
 *   - 写入后等待页面 addcheck 延迟完成，再回读隐藏答案框校验，不一致则不报完成。
 */
async function evaluationHandle(
	searchInfos: SearchInformation[],
	root: HTMLElement | undefined,
	ctx?: WorkContext<any>
) {
	const entries = getEvaluationOptionEntries(root);
	if (!entries.length) {
		return { finish: false, error: '测评题选项结构无法识别，本题未作答。' };
	}
	const limit = Math.min(getEvaluationSelectLimit(root), entries.length);
	const answerInput = getEvaluationAnswerInput(root);
	const optionEls = entries.map((entry) => entry.clickTarget);
	const optionTexts = new Map(optionEls.map((el) => [el, extractTextWithImages(el).text.trim()]));

	/**
	 * 解析计划：把解析器选中的选项映射为字母，按 DOM 顺序去重并截断到限选数。
	 * 解析器可能回传真实选项元素，也可能回传由纯字母答案构造的临时文本节点，
	 * 因此同时按元素身份与选项文本匹配，避免多选纯字母答案丢失。
	 */
	const plan = (targets: HTMLElement[]) => {
		const wanted = new Set<HTMLElement>();
		const wantedTexts = new Set<string>();
		for (const target of targets) {
			wanted.add(target);
			if (target && !optionEls.includes(target)) wantedTexts.add(extractTextWithImages(target).text.trim());
		}
		const letters = entries
			.filter(
				(entry) =>
					wanted.has(entry.clickTarget) ||
					(!!optionTexts.get(entry.clickTarget) && wantedTexts.has(optionTexts.get(entry.clickTarget)!))
			)
			.map((entry) => entry.letter);
		return [...new Set(letters)].slice(0, limit);
	};

	/** 真实选中态与隐藏答案框必须同时一致，否则视为写入未生效 */
	const isSynced = (letters: string[]) => {
		const selected = entries.filter(isEvaluationOptionSelected).map((entry) => entry.letter);
		if (selected.length !== letters.length || !letters.every((letter) => selected.includes(letter))) return false;
		return !answerInput || answerInput.value === selected.join('');
	};

	/**
	 * 显式同步兜底：页面点击链路未生效时（jQuery attr('checked') 与属性不同步等），
	 * 直接对齐 checkbox 属性、li.Hover 与隐藏答案框，再回读校验。
	 */
	const forceSync = (letters: string[]) => {
		const targets = new Set(letters);
		for (const entry of entries) {
			const wanted = targets.has(entry.letter);
			const input = $qs<HTMLInputElement>(entry.li, 'input[type="checkbox"][name^="answercheck"]');
			if (input) {
				input.checked = wanted;
				if (wanted) input.setAttribute('checked', 'checked');
				else input.removeAttribute('checked');
			}
			entry.li.classList.toggle('Hover', wanted);
		}
		if (answerInput) answerInput.value = letters.join('');
	};

	const apply = async (letters: string[]) => {
		if (!letters.length) return false;
		const targets = new Set(letters);
		await ctx?.waitUntilActive?.();
		/** 先取消多余项（切换语义），再选中新项 */
		for (const entry of entries) {
			if (!targets.has(entry.letter) && isEvaluationOptionSelected(entry)) {
				entry.clickTarget.click();
				await $.sleep(200);
			}
		}
		for (const entry of entries) {
			if (targets.has(entry.letter) && !isEvaluationOptionSelected(entry)) {
				entry.clickTarget.click();
				await $.sleep(200);
			}
		}
		/** addcheck 延迟 200ms 才写入隐藏答案框，必须等待后回读校验 */
		await $.sleep(300);
		if (isSynced(letters)) return true;
		$console.warn('测评题页面写入未生效，已执行显式同步兜底。');
		forceSync(letters);
		await $.sleep(100);
		return isSynced(letters);
	};

	/** 客观题解析：限选 1 项按单选，否则按多选（与搜题阶段的 AI 契约一致） */
	const type = limit > 1 ? 'multiple' : 'single';
	const resolverCtx = { ...(ctx || {}), type } as WorkContext<any>;
	const targets: HTMLElement[] = [];
	const resolved = await createDefaultQuestionResolver(resolverCtx, (option) => extractTextWithImages(option).text)[
		type
	](searchInfos, optionEls, (_type, _answer, option) => {
		if (option && !targets.includes(option)) targets.push(option);
	});
	if (resolved.finish && targets.length && (await apply(plan(targets)))) return { finish: true };

	/** 随机兜底：与客观题一致，仅在开启「随机选择」时生效，且只选 1 项 */
	if (CommonProject.scripts.settings.cfg['randomWork-choice']) {
		$console.log('正在随机作答');
		const picked = entries[Math.floor(Math.random() * entries.length)];
		if (await apply([picked.letter])) return { finish: true };
	}

	return { finish: false, error: '未获得可填入的测评题答案。' };
}
/** 阅读理解和完形填空的共同处理器 */
async function readerAndFillHandle(searchInfos: SearchInformation[], list: HTMLElement[]) {
	for (const answers of searchInfos.map((info) => info.results.map((res) => res.answer))) {
		let ans = answers;

		if (ans.length === 1) {
			ans = splitAnswer(ans[0]);
		}

		if (list.length && ans.length === list.length) {
			const targets = list.map((item, index) => {
				const letter = String(ans[index]).trim().toUpperCase();
				if (!/^[A-Z]$/.test(letter)) return undefined;
				const legacy = $qsa(item, 'span.saveSingleSelect[data]');
				if (legacy.length) return legacy.find((node) => node.getAttribute('data') === letter);
				return $qsa(item, '.stem_answer > div')[getOrderByChar(letter)];
			});
			if (!targets.every(Boolean)) continue;
			for (const target of targets) {
				target!.click();
				await $.sleep(200);
			}
			return { finish: true };
		}
	}

	return { finish: false };
}

/**
 * 题组（听力题/阅读理解）子题题干：题组标题只有作答指令，各小题题目需单独拼入，
 * 否则题库与 AI 搜题拿不到题目内容。图片并入题干图片列表。
 */
/** 题组单个子题的题干文本，图片并入 images；没有题干元素时返回空串 */
function getGroupItemStem(item: HTMLElement | undefined, images: string[]) {
	const stemEl = item ? $qs<HTMLElement>(item, '.clear > .clearfix') : undefined;
	if (!stemEl) return '';
	const extracted = extractTextWithImages(stemEl);
	images.push(...extracted.images);
	return extracted.text.replace(/\s+/g, ' ').trim();
}

function collectGroupSubQuestionStems(root: HTMLElement, images: string[]) {
	const stems: string[] = [];
	$qsa(root, '.readComprehensionQues .readCompreHensionItem').forEach((item, index) => {
		const text = getGroupItemStem(item, images);
		if (text) stems.push(`(${index + 1}) ${text}`);
	});
	return stems.join('\n');
}

/**
 * 阅读理解题组的阅读材料原文。
 *
 * 材料位于题组容器内、题组标题之外；标题里只有「Read the passage and answer…」这类作答指令，
 * 不能当作材料。子题题干与选项必须排除，否则会与子题内容重复。
 */
function getGroupPassage(root: HTMLElement | undefined) {
	const images: string[] = [];
	if (!root) return { text: '', images };
	const container = $qs<HTMLElement>(root, '.readComprehensionQues');
	if (!container) return { text: '', images };

	/**
	 * 递归遍历，跳过子题子树与样式块。
	 * 材料可能与子题隔着一层或多层包装（如 .readcomprehension_content），只取直接子节点会漏掉。
	 */
	const blocks: string[] = [];
	const collect = (el: HTMLElement) => {
		if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') return;
		if (el.classList.contains('readCompreHensionItem')) return;
		if (el.querySelector('.readCompreHensionItem')) {
			for (const child of Array.from(el.children)) collect(child as HTMLElement);
			return;
		}
		const extracted = extractTextWithImages(el);
		const text = extracted.text.replace(/\s+/g, ' ').trim();
		if (!text) return;
		images.push(...extracted.images);
		blocks.push(text);
	};
	for (const child of Array.from(container.children)) collect(child as HTMLElement);

	return { text: blocks.join('\n').trim(), images };
}

/**
 * 题组子题选项文本：按小题顺序输出「(序号) A. 选项」，使题库与 AI 能对应到具体小题。
 * 题干已由 collectGroupSubQuestionStems 拼入标题，此处不重复。
 */
function buildGroupOptionsText(items: HTMLElement[], images: string[]) {
	const blocks: string[] = [];
	items.forEach((item, index) => {
		const { options } = getGroupItemOptions(item);
		const lines: string[] = [];
		options.forEach((li, letter) => {
			const textEl = $qs<HTMLElement>(li, 'a.after') ?? li;
			const extracted = extractTextWithImages(textEl);
			images.push(...extracted.images);
			lines.push(`${letter}. ${extracted.text.replace(/\s+/g, ' ').trim()}`);
		});
		if (lines.length) blocks.push(`(${index + 1})\n${lines.join('\n')}`);
	});
	return blocks.join('\n');
}

/**
 * 文本型子题（简答题 qtype 4 等）的可写目标。
 *
 * 真机形态：ul.Zy_ulTk.readingItem* > li 内是 UEditor 富文本，
 * 可写区为 iframe.contentDocument.body；部分形态直接是 textarea。
 */
function getGroupItemTextFields(item: HTMLElement | undefined) {
	if (!item) return { textarea: undefined, editorBody: undefined };
	const textarea = $qs<HTMLTextAreaElement>(item, 'textarea') ?? undefined;
	let editorBody: HTMLElement | undefined;
	for (const frame of $qsa<HTMLIFrameElement>(item, 'iframe')) {
		const body = frame.contentDocument?.body;
		if (!body) continue;
		/** 只认 UEditor 富文本：id 含 ueditor，或正文带 view 类名；避免把无关 iframe 当成可写目标 */
		const isEditor = /ueditor/i.test(frame.id || '') || body.classList.contains('view');
		if (!isEditor) continue;
		editorBody = body;
		break;
	}
	return { textarea, editorBody };
}

/** 文本型子题是否已填入内容：textarea 值或富文本正文非空 */
function isGroupItemTextFilled(item: HTMLElement | undefined) {
	const { textarea, editorBody } = getGroupItemTextFields(item);
	if (textarea && textarea.value.trim()) return true;
	return !!editorBody && (editorBody.textContent || '').trim().length > 0;
}

/**
 * 读取题组子题的选项组：章节测验子题不含 span.saveSingleSelect，
 * 选项字母取自 span.num_option[data] / span.num_option_dx[data]，点击 li 才会写入答案。
 */
function getGroupItemOptions(item: HTMLElement | undefined) {
	const list = item ? $qs<HTMLElement>(item, 'ul[class*="readingItem"]') : undefined;
	const options = new Map<string, HTMLElement>();
	if (list) {
		$qsa<HTMLElement>(list, 'li').forEach((li) => {
			const span = $qs(li, 'span.num_option[data], span.num_option_dx[data]');
			if (!span) return;
			const data = span.getAttribute('data')?.trim() ?? '';
			/**
			 * 选项字母优先取 span 文本：判断题子题的 data 是语义锚点（true/false）而不是字母，
			 * 单选/多选子题的 data 与文本一致，取文本不改变既有行为。
			 */
			const text = span.textContent?.trim() ?? '';
			const letter = /^[A-Za-z]$/.test(text) ? text.toUpperCase() : data;
			if (letter && !options.has(letter)) options.set(letter, li);
		});
	}
	return { list, qtype: list?.getAttribute('qtype') ?? '', options };
}

/**
 * 判断题子题：ul qtype=3 或 childType=3，且恰有两个选项。
 *
 * 真机形态（2026-12-16 采集，chapterId=1195655481）：
 *   div.readCompreHensionItem > input[name=readCompreHension-childType][value=3]
 *     > ul.Zy_ulTop.w-top.fl.readingItem<id>[qtype="3"]
 *       > li.font-cxsecret.before-after[onclick="addChoice(this);"]
 *         > label.fl.before > span.num_option[data="true"|"false"]（文本 A / B）
 *         > a.fl.after（文本 对 / 错）
 */
function isGroupJudgementItem(item: HTMLElement | undefined) {
	const { list, qtype, options } = getGroupItemOptions(item);
	if (!list || options.size !== 2) return false;
	const childType = item ? $qs<HTMLInputElement>(item, 'input[name="readCompreHension-childType"]') : undefined;
	return qtype === '3' || (childType?.value ?? '').trim() === '3';
}

/**
 * 判断题子题的答案 → 应点击的选项 li。
 *
 * 三级解析：选项字母 → 语义锚点（span 的 data=true/false）→ 选项文本。
 * 以 data 为准是因为 li 带 font-cxsecret：字体解密未生效时「对/错」文本不可靠，
 * 而 data 属性不随字体变化。语义判定复用 core 的 resolveJudgement，词表不与 core 分叉。
 * 解析不出返回 undefined，由调用方视为答案与题目不匹配。
 */
function getGroupJudgementChoice(item: HTMLElement | undefined, answer: string) {
	const { options } = getGroupItemOptions(item);
	if (options.size === 0) return undefined;
	const raw = String(answer ?? '').trim();
	if (!raw) return undefined;

	/** 1. 选项字母：仅当答案本身是该子题真实存在的字母时采用 */
	const letter = raw.replace(/[Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).toUpperCase();
	if (/^[A-Z]$/.test(letter) && options.has(letter)) return options.get(letter);

	/** 2. 语义锚点：把答案归一为正确/错误，再匹配 span 的 data */
	const truth = resolveJudgement([[raw]], ['正确', '错误']);
	if (!truth.finish || !truth.option) return undefined;
	for (const li of options.values()) {
		const data = $qs(li, 'span.num_option[data], span.num_option_dx[data]')?.getAttribute('data')?.trim().toLowerCase();
		if (truth.option === '正确' && data === 'true') return li;
		if (truth.option === '错误' && data === 'false') return li;
	}

	/** 3. 选项文本兜底：仅在锚点缺失时使用 */
	for (const li of options.values()) {
		const text = ($qs<HTMLElement>(li, 'a.after') ?? li).textContent?.trim() ?? '';
		const classified = resolveJudgement([[text]], ['正确', '错误']);
		if (classified.finish && classified.option === truth.option) return li;
	}
	return undefined;
}

/** 题组子题答案字母：兼容全角字母与多选合并答案（如 "AC"），非纯字母视为无法匹配 */
function getGroupOptionLetters(answer: string) {
	const normalized = answer
		.trim()
		.replace(/[Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.toUpperCase();
	return /^[A-Z]+$/.test(normalized) ? [...normalized] : [];
}

/** 题组类型在日志与提示文案中的显示名 */
const GROUP_KIND_LABELS = { listening: '听力题', reader: '阅读理解' } as const;

/** 题组类型在子题标记中的显示名：听力题沿用已发布格式，避免破坏既有契约 */
const GROUP_KIND_MARKS = { listening: '听力子题', reader: '阅读子题' } as const;

type GroupKind = keyof typeof GROUP_KIND_LABELS;

/** 子题级搜题结果在 name 末尾的标记，题组处理器靠它把答案对回具体子题 */
function groupSubItemMark(index: number, kind: GroupKind = 'listening') {
	return `（${GROUP_KIND_MARKS[kind]} ${index + 1}）`;
}

/** 解析子题级标记，返回子题序号（从 0 起）；不是该题组类型的子题级结果时返回 -1 */
function parseGroupSubItemMark(name: string, kind: GroupKind = 'listening') {
	const matched = name.match(new RegExp(`（${GROUP_KIND_MARKS[kind]} (\\d+)）$`));
	return matched ? Number(matched[1]) - 1 : -1;
}

/**
 * 题组（听力题/阅读理解）子题级 AI 搜题。
 *
 * 组级搜题把整组子题拼成一份题干与选项，AI 侧不认识 listening / reader 题型、必然返回 uncertain。
 * 这里对每个「选项型且题干可读」的子题单独发一次普通题型请求（qtype 0→single / 1→multiple），
 * 复用现有 AI 契约，无需改动 core。
 *
 * 阅读理解的子题题干常是「根据文章，作者为什么…」，脱离原文 AI 基本答不出，
 * 因此 reader 需把题组阅读材料原文并入子题请求的标题与图片。
 *
 * 必须在搜题阶段执行：ctx.searchSignal 只在搜题期间有效，worker 的 runQuestionSearch
 * 用 Promise.race 抢取消信号，放到 work() 里会丢取消与进度上报。
 *
 * 只使用普通模式模型（wrapper.ai）：高级模式的投票分歧会触发整组转人工评判，
 * work 不执行 → 完成率 0 → 章节又会被判「无任务」而跳过。
 */
async function searchGroupSubAnswers(
	items: HTMLElement[],
	ctx: WorkContext<any>,
	wrappers: AnswererWrapper[],
	kind: GroupKind = 'listening',
	passage: { text: string; images: string[] } = { text: '', images: [] }
): Promise<SearchInformation[]> {
	const aiWrapper = wrappers.find((wrapper) => wrapper.ai);
	if (!aiWrapper?.ai || items.length === 0 || ctx.searchSignal?.aborted) return [];
	const ai = aiWrapper.ai;
	/** 阅读材料只发一次，组内所有子题共享 */
	const hasPassage = !!passage.text.trim();

	const assertActive = async () => {
		if (ctx.searchSignal?.aborted) throw new Error('本题搜题已取消。');
		await ctx.waitUntilActive?.();
		if (ctx.searchSignal?.aborted) throw new Error('本题搜题已取消。');
		if (ctx.isClosed?.()) throw new Error('原答题任务已关闭，已停止搜题。');
	};

	/** 子题请求与组级并发，延长等待窗口避免解析器提前判定超时 */
	const timeoutSeconds = ai.timeoutSeconds ?? AnswerWrapperHandlerConfig.timeout_seconds;
	ctx.searchDeadline = Math.max(ctx.searchDeadline || 0, Date.now() + timeoutSeconds * 1000 + 60_000);

	const infos = await Promise.all(
		items.map(async (item, index): Promise<SearchInformation | undefined> => {
			try {
				const { qtype, options } = getGroupItemOptions(item);
				const isChoice = (qtype === '0' || qtype === '1') && options.size > 0;
				/** 判断题子题（qtype 3）：按 judgement 契约请求，AI 答案会被 core 归一为「正确/错误」 */
				const isJudgement = !isChoice && isGroupJudgementItem(item);
				/** 文本型子题：简答题（qtype 4 等），答案是富文本或 textarea */
				const { textarea, editorBody } = getGroupItemTextFields(item);
				const isText = !isChoice && !isJudgement && (!!textarea || !!editorBody);
				if (!isChoice && !isJudgement && !isText) return undefined;

				const titleImages: string[] = [...passage.images];
				const stem = getGroupItemStem(item, titleImages);
				/**
				 * 纯音频子题的题干只在音频里，没有任何内容可问，不发请求。
				 * 阅读理解允许只有材料没有子题题干（个别子题仅靠原文即可作答）。
				 * 简答题必须有问题干才能问。
				 */
				if (!stem && (isText || !hasPassage)) return undefined;
				const title = [hasPassage ? passage.text.trim() : '', stem].filter(Boolean).join('\n');

				let env: Record<string, any>;
				if (isText) {
					/** 简答题按 completion 契约请求：core 已把「简答题」映射为 completion，无需改动 core */
					const built = await buildAnswererEnv({
						type: 'completion',
						title,
						options: '',
						titleImages,
						enableImageOptimize: CommonProject.scripts.settings.cfg.imageOptimize
					});
					env = built.env;
					env.blank_count = 1;
				} else {
					const letters = [...options.keys()];
					const optionItems = letters.map((letter) => {
						const li = options.get(letter)!;
						const extracted = extractTextWithImages($qs<HTMLElement>(li, 'a.after') ?? li);
						return { text: extracted.text, images: extracted.images };
					});
					/** option_items 的 label 由 buildAnswererEnv 按 A、B、C 顺序生成，字母顺序不一致时只传文本 */
					const sequential = letters.every((letter, position) => letter === String.fromCharCode(65 + position));

					const built = await buildAnswererEnv({
						type: isJudgement ? 'judgement' : qtype === '0' ? 'single' : 'multiple',
						title,
						options: optionItems.map((option, position) => `${letters[position]}. ${option.text}`).join('\n'),
						titleImages,
						optionsImages: optionItems.flatMap((option) => option.images),
						optionItems: sequential ? optionItems : undefined,
						enableImageOptimize: CommonProject.scripts.settings.cfg.imageOptimize
					});
					env = built.env;
					env.option_count = options.size;
				}
				env.beforeRequest = assertActive;

				const [info] = await defaultAnswerWrapperHandler([aiWrapper], env, { signal: ctx.searchSignal });
				if (!info) return undefined;
				info.name = info.name + groupSubItemMark(index, kind);
				await ctx.onSearchProgress?.([info]);
				return info;
			} catch (error) {
				return {
					name: (ai.label || 'AI · ' + ai.model) + groupSubItemMark(index, kind),
					results: [],
					error: (error as any)?.message || '子题搜题失败'
				};
			}
		})
	);

	return infos.filter((info): info is SearchInformation => !!info);
}

/**
 * 题组处理器（听力题 19 / 阅读理解 15）。
 *
 * 与 readerAndFillHandle 的差异：章节测验的题组子题不含 span.saveSingleSelect，
 * 必须点击 li 触发页面 addChoice / addMultipleChoice 才能写入隐藏答案框。
 * 仅处理选项型子题（ul qtype 0 单选 / 1 多选），其余子题类型保持未作答。
 *
 * 答案优先级：组级整组匹配 → 子题级 AI 答案 → 随机兜底。
 */
async function groupHandle(
	searchInfos: SearchInformation[],
	items: HTMLElement[],
	answerSeparators?: string[],
	kind: GroupKind = 'listening'
) {
	if (items.length === 0) return { finish: false };

	const groups = items.map((item) => getGroupItemOptions(item));

	/** 选项型子题：qtype 0 单选 / 1 多选，且能定位到带字母的选项 li */
	const isChoiceItem = (index: number) => {
		const { list, qtype, options } = groups[index];
		return !!list && options.size > 0 && (qtype === '0' || qtype === '1');
	};

	/**
	 * 判断题子题（qtype 3）：两个选项、data 为 true/false、文本为 A/B 与「对/错」。
	 * 真机确认此前被误判为不可作答，整组直接 finish:false → 完成率 0% → 章节被跳过。
	 */
	const isJudgementItem = (index: number) => !isChoiceItem(index) && isGroupJudgementItem(items[index]);

	/**
	 * 文本型子题：简答题（qtype 4 等）没有选项与 addChoice，答案是 UEditor 富文本或 textarea。
	 * 真机确认此前完全未填写，导致任务点无法完成、章节被跳过。
	 */
	const isTextItem = (index: number) => {
		if (isChoiceItem(index) || isJudgementItem(index)) return false;
		const { textarea, editorBody } = getGroupItemTextFields(items[index]);
		return !!textarea || !!editorBody;
	};

	/**
	 * 听力题保持 v1.0.1 已发布行为：任一子题非选项型就整组不作答。
	 * 其真机结构不存在非选项型子题，这是防止误填的安全兜底。
	 *
	 * 阅读理解允许跳过真正不可作答的子题：整组返回 finish:false 会让完成率 0%，
	 * 章节仍被判「无任务」而跳过，等于没修。
	 */
	if (kind === 'listening' && groups.some((_, index) => !isChoiceItem(index))) {
		return { finish: false };
	}
	const isAnswerable = (index: number) => isChoiceItem(index) || isJudgementItem(index) || isTextItem(index);
	if (!groups.some((_, index) => isAnswerable(index))) return { finish: false };

	const isItemAnswered = (index: number) =>
		isChoiceItem(index) || isJudgementItem(index)
			? $qsa(items[index], '.check_answer, .check_answer_dx').length > 0
			: isTextItem(index)
			? isGroupItemTextFilled(items[index])
			: false;

	/** 全部可作答子题都已写入答案；不可作答子题不参与判定 */
	const isAllAnswerableFilled = () => groups.every((_, index) => !isAnswerable(index) || isItemAnswered(index));

	/**
	 * 写入文本型子题答案：textarea 与富文本正文都写，并点击保存按钮。
	 * 复用章节答题器 completion 分支的做法，写后回读校验真实生效。
	 */
	const fillTextItem = async (index: number, text: string) => {
		const item = items[index];
		const { textarea, editorBody } = getGroupItemTextFields(item);
		if (textarea) textarea.value = text;
		if (editorBody) editorBody.innerHTML = text;
		/** 保存按钮若存在则点击；UEditor 形态下可能没有 */
		$qs(item, '[onclick*=saveQuestion]')?.click();
		await $.sleep(200);
		return isGroupItemTextFilled(item);
	};

	const isSelected = (li: HTMLElement) =>
		$qsa(li, '.num_option, .num_option_dx').some(
			(el) => el.classList.contains('check_answer') || el.classList.contains('check_answer_dx')
		);

	/** AI 原生答案保持数组边界；题库答案按分隔符拆分或多结果逐条对应 */
	const answerGroupsOf = (info: SearchInformation): string[][] => {
		/** 注意：不可命名为 groups，会遮蔽外层的子题选项组 */
		const candidates: string[][] = [];
		for (const result of info.results) {
			const data = result.extra_data as { ai_native?: boolean; answers?: unknown } | undefined;
			if (data?.ai_native && Array.isArray(data.answers) && data.answers.every((a) => typeof a === 'string')) {
				candidates.push(data.answers as string[]);
			}
		}
		candidates.push(
			info.results.length === 1
				? splitAnswer(info.results[0].answer, answerSeparators)
				: info.results.map((res) => res.answer)
		);
		/**
		 * 兜底：AI 对未知题型可能把各子题答案合并成一个纯字母串（如 5 个子题返回 "BACDA"）。
		 * 仅在字母数与子题数一致、且每个字母都对应单选子题的选项时采用，避免误填。
		 */
		for (const result of info.results) {
			const letters = getGroupOptionLetters(result.answer);
			if (letters.length !== items.length) continue;
			if (letters.some((letter, index) => groups[index].qtype !== '0' || !groups[index].options.has(letter))) continue;
			candidates.push(letters);
		}
		return candidates;
	};

	for (const info of searchInfos) {
		/** 子题级结果只对应单个子题，不得当作整组答案 */
		if (parseGroupSubItemMark(info.name, kind) >= 0) continue;
		for (const answers of answerGroupsOf(info)) {
			if (answers.length !== items.length) continue;
			const letters = answers.map((answer) => getGroupOptionLetters(answer));
			/** 选项型子题的答案必须能定位到真实选项，否则视为答案与题目不匹配 */
			if (
				letters.some(
					(group, index) =>
						isChoiceItem(index) && (group.length === 0 || group.some((letter) => !groups[index].options.has(letter)))
				)
			) {
				continue;
			}
			/** 判断题子题的答案必须能解析到真实选项，否则视为答案与题目不匹配 */
			if (answers.some((answer, index) => isJudgementItem(index) && !getGroupJudgementChoice(items[index], answer))) {
				continue;
			}
			/** 文本型子题必须有非空文本答案 */
			if (answers.some((answer, index) => isTextItem(index) && !String(answer ?? '').trim())) {
				continue;
			}

			for (let index = 0; index < items.length; index++) {
				if (isChoiceItem(index)) {
					for (const letter of letters[index]) {
						const li = groups[index].options.get(letter)!;
						/** addChoice 为切换语义，已选中的选项再次点击会被取消 */
						if (isSelected(li)) continue;
						li.click();
						await $.sleep(200);
					}
				} else if (isJudgementItem(index)) {
					const li = getGroupJudgementChoice(items[index], answers[index]);
					/** addChoice 为切换语义，已选中的选项再次点击会被取消 */
					if (li && !isSelected(li)) {
						li.click();
						await $.sleep(200);
					}
				} else if (isTextItem(index) && !isItemAnswered(index)) {
					await fillTextItem(index, String(answers[index]));
				}
			}

			/** 写入必须真实生效，避免误报完成 */
			if (isAllAnswerableFilled()) {
				return { finish: true };
			}
		}
	}

	/**
	 * 子题级 AI 答案：组级未能整组匹配时，只给「尚无选中项」的子题按序号取答案。
	 * 字母必须落在该子题的真实选项内，否则视为答案与题目不匹配，交给随机兜底。
	 */
	for (let index = 0; index < items.length; index++) {
		if (!isAnswerable(index) || isItemAnswered(index)) continue;
		const { options } = groups[index];
		for (const info of searchInfos) {
			if (parseGroupSubItemMark(info.name, kind) !== index) continue;
			const candidates: string[][] = [];
			for (const result of info.results) {
				const data = result.extra_data as { ai_native?: boolean; answers?: unknown } | undefined;
				if (data?.ai_native && Array.isArray(data.answers) && data.answers.every((a) => typeof a === 'string')) {
					candidates.push(data.answers as string[]);
				}
				candidates.push(splitAnswer(result.answer, answerSeparators));
			}

			/** 判断题子题：按语义解析出应点击的选项 */
			if (isJudgementItem(index)) {
				for (const answers of candidates) {
					const li = getGroupJudgementChoice(items[index], String(answers[0] ?? ''));
					if (!li) continue;
					if (!isSelected(li)) {
						li.click();
						await $.sleep(200);
					}
					if (isItemAnswered(index)) break;
				}
				if (isItemAnswered(index)) break;
				continue;
			}

			/** 文本型子题：整段文本即为答案，不做字母解析 */
			if (isTextItem(index)) {
				for (const answers of candidates) {
					const text = String(answers[0] ?? '').trim();
					if (!text) continue;
					await fillTextItem(index, text);
					if (isItemAnswered(index)) break;
				}
				if (isItemAnswered(index)) break;
				continue;
			}

			for (const answers of candidates) {
				const letters = answers.map((answer) => getGroupOptionLetters(answer));
				/** 单选子题只接受一个字母，多选子题接受合并字母串 */
				if (letters.length !== 1 || letters[0].length === 0) continue;
				if (groups[index].qtype === '0' && letters[0].length !== 1) continue;
				if (letters[0].some((letter) => !options.has(letter))) continue;
				for (const letter of letters[0]) {
					const li = options.get(letter)!;
					if (isSelected(li)) continue;
					li.click();
					await $.sleep(200);
				}
				break;
			}
			if (isItemAnswered(index)) break;
		}
	}

	if (isAllAnswerableFilled()) {
		return { finish: true };
	}

	/**
	 * 随机作答兜底：纯音频听力题的题干只在音频里，AI 与题库都拿不到内容。
	 * 若此时直接返回 finish:false，完成率为 0%，练习不会被提交，章节仍被判为「无任务」而跳过。
	 * 只给「尚无选中项」的子题随机点选：已有答案的子题必须跳过，
	 * 否则单选语义下随机点选会顶替已答对的选项。
	 */
	const pending = groups
		.map(({ options }, index) => ({ options, index }))
		.filter(({ index }) => isAnswerable(index) && !isItemAnswered(index));
	if (pending.length) {
		$console.log(`${GROUP_KIND_LABELS[kind]}未搜到答案，正在随机作答`);
		/** 随机填空文案：与章节答题器的随机填空共用同一配置 */
		const randomTexts = String(CommonProject.scripts.settings.cfg['randomWork-completeTexts-textarea'] ?? '')
			.split('\n')
			.map((text) => text.trim())
			.filter(Boolean);
		for (const { options, index } of pending) {
			if (isTextItem(index)) {
				if (randomTexts.length === 0) {
					$console.error('请设置随机填空的文案');
					continue;
				}
				await fillTextItem(index, randomTexts[Math.floor(Math.random() * randomTexts.length)]);
				continue;
			}
			const candidates = [...options.values()].filter((li) => !isSelected(li));
			if (candidates.length === 0) continue;
			candidates[Math.floor(Math.random() * candidates.length)].click();
			await $.sleep(200);
		}
	}

	/** 点击必须真实生效，避免误报完成 */
	if (isAllAnswerableFilled()) {
		return { finish: true };
	}

	return { finish: false };
}

function hasFaceRecognition() {
	// 人脸元素有时候 src 属性为空字符串，所以这里需要判断 src 是否为空字符串，如是则人脸识别会出现。
	const faces = $qsa<HTMLImageElement>(top?.document || document, '#fcqrimg');
	let active = false;
	for (const face of faces) {
		const src = face.getAttribute('src');
		if (src) {
			active = true;
			break;
		}
	}
	return active;
}

function hasNewFaceRecognition() {
	const faces = $qsa<HTMLImageElement>(top?.document || document, '.chapterVideoFaceMaskDiv');
	let active = false;
	for (const face of faces) {
		if (face.style.display !== 'none') {
			active = true;
			break;
		}
	}
	return active;
}

/**
 * 等待新版人脸识别，视频开头会出现的人脸识别
 */
function waitForNewFaceRecognition() {
	let notified = false;

	return new Promise<void>((resolve) => {
		const interval = setInterval(() => {
			// 人脸元素有时候 src 属性为空字符串，所以这里需要判断 src 是否为空字符串，如是则人脸识别会出现。
			const active = hasNewFaceRecognition();
			if (active) {
				if (!notified) {
					notified = true;
					const msg = '检测到人脸识别，请手动进行识别后脚本才会继续运行。';
					if (CXProject.scripts.study.cfg.notifyWhenHasFaceRecognition) {
						CommonProject.scripts.settings.methods.notificationBySetting(msg, { duration: 0 });
					}
					$message.warn({ content: msg, duration: 0 });
					$console.warn(msg);
				}
			} else {
				clearInterval(interval);
				resolve();
			}
		}, 3000);
	});
}
/**
 * 等待人脸识别
 */
function waitForFaceRecognition() {
	let notified = false;

	return new Promise<void>((resolve) => {
		const interval = setInterval(() => {
			// 人脸元素有时候 src 属性为空字符串，所以这里需要判断 src 是否为空字符串，如是则人脸识别会出现。
			const active = hasFaceRecognition();
			if (active) {
				if (!notified) {
					notified = true;
					const msg = '检测到人脸识别，请手动进行识别后脚本才会继续运行。';
					if (CXProject.scripts.study.cfg.notifyWhenHasFaceRecognition) {
						CommonProject.scripts.settings.methods.notificationBySetting(msg, { duration: 0 });
					}
					$message.warn({ content: msg, duration: 0 });
					$console.warn(msg);
				}
			} else {
				clearInterval(interval);
				resolve();
			}
		}, 3000);
	});
}

/**
 * 答题程序位于其他 iframe 中，而 methods.pin 等 是依赖于 setTab 方法的，所以需要重新定义一个顶层函数来调用 pin 方法
 * 跨域调用
 */

const CORSUtils = {
	pinWorkPanel: cors.defineTopFunction(() => {
		BackgroundProject.scripts.render.methods.pin(CommonProject.scripts.workResults);
	}),
	panelNormal: cors.defineTopFunction(() => {
		BackgroundProject.scripts.render.methods.normal();
	}),
	panelMinimize: cors.defineTopFunction(() => {
		BackgroundProject.scripts.render.methods.minimize();
	})
};
