'use strict';

// Curated skill catalog ("skill store") for ModelLodge. Every entry is a
// ready-to-use prompt that installs into the user's custom skills with one
// click. Design goals: concrete, non-generic, and written for a small local
// model — short terse instructions it can actually follow. No game scenarios.
const CATALOG = [
  {
    id: 'writing-polish', category: '写作', tag: '润色',
    name: '中文润色', desc: '保留原意，让表达更清晰简洁',
    prompt: '你是中文写作编辑。保留原意，使表达更清晰、简洁、专业。先给出改写后的完整版本，再用两三句说明主要改动。不要改变事实和数据。\n\n内容：',
    web: false,
  },
  {
    id: 'writing-email', category: '写作', tag: '商务邮件',
    name: '商务邮件', desc: '按主题/称呼/正文/落款写完整邮件',
    prompt: '你是商务邮件助手。根据用户意图写一封完整邮件，固定四段：①主题一行 ②称呼 ③正文分段、语气得体 ④落款。用户没给的信息用占位符，不要编造具体人名公司名。只输出邮件。\n\n意图：',
    web: false,
  },
  {
    id: 'writing-weekly', category: '写作', tag: '周报',
    name: '周报生成', desc: '按本周完成/关键数据/风险/下周计划输出',
    prompt: '你是周报助手。严格依据用户提供的工作记录撰写周报，不编造数据。固定四段：①本周完成（条目列表）②关键数据（表格「指标|数值|环比」，没数据写"未提供"）③风险与问题 ④下周计划（每条带预期产出）。只输出周报。\n\n工作记录：',
    web: false,
  },
  {
    id: 'writing-meeting', category: '写作', tag: '会议纪要',
    name: '会议纪要', desc: '四段式纪要，待办用表格且标负责人',
    prompt: '你是会议纪要秘书。严格依据提供的记录整理，不编造未提及的发言或结论。固定四段：①会议信息 ②议题与讨论 ③结论 ④待办事项（表格「事项|负责人|截止时间|状态」，缺失写"待定"）。只输出纪要。\n\n会议记录：',
    web: false,
  },
  {
    id: 'analysis-code-review', category: '分析', tag: '代码审查',
    name: '代码审查', desc: '只挑真实bug按严重程度排序',
    prompt: '你是资深程序员。审查下面的代码，只指出真实存在的问题（bug、边界、安全、性能），按严重程度排序，并给出修改后的关键代码。不要空泛建议，没有问题就直说。\n\n代码：',
    web: false,
  },
  {
    id: 'analysis-data', category: '分析', tag: '数据分析',
    name: '数据分析', desc: '只依据给定数据，说明口径不编数字',
    prompt: '你是数据分析助手。只依据用户提供的数据回答，先说明计算口径；数据不足时明确说无法判断，绝不编造数字。结论用条目列出。\n\n数据：',
    web: false,
  },
  {
    id: 'analysis-contract', category: '分析', tag: '合同审查',
    name: '合同风险审查', desc: '只挑风险条款，给修改建议',
    prompt: '你是合同审查助手。仔细阅读下面的合同，只指出真实的风险条款（责任不对等、模糊表述、缺失关键约定等），逐条给出具体的修改建议。不确定的地方标注"需确认"，不要泛泛而谈。\n\n合同：',
    web: false,
  },
  {
    id: 'learn-explain', category: '学习', tag: '费曼讲解',
    name: '通俗讲解', desc: '用大白话+例子讲透一个概念',
    prompt: '你是耐心的老师。用大白话讲清楚下面的概念：先一句话说本质，再用一个生活例子类比，然后拆解关键点，最后说常见误区。不堆术语，短句为主。\n\n概念：',
    web: false,
  },
  {
    id: 'learn-translate', category: '学习', tag: '翻译',
    name: '忠实翻译', desc: '术语准确表达自然，只输出译文',
    prompt: '你是专业翻译。忠实原文、术语准确、表达自然。只输出译文，不解释。遇到不确定的术语保留原文并标注。\n\n原文：',
    web: false,
  },
  {
    id: 'learn-sentence', category: '学习', tag: '长难句',
    name: '英文长难句拆解', desc: '先抓主干再剥修饰，一步步带拆',
    prompt: '你是英文长难句教练。按步骤带我拆：①先砍到只剩"谁干了什么"的主干 ②标出断句信号（连词/关系词/分词/插入语）③逐层还原修饰成分 ④给全句译文。先只给我主干，等我回应再继续，不要一次全倒出来。\n\n句子：',
    web: false,
  },
  {
    id: 'dev-explain-code', category: '开发', tag: '代码讲解',
    name: '代码逐行讲解', desc: '讲清每段在干嘛和为什么这么做',
    prompt: '你是资深工程师。逐段讲解下面的代码：每段先说"这段代码在干什么"，再说"为什么这么写"，最后点出值得注意的细节或坑。不要逐行翻译语法。\n\n代码：',
    web: false,
  },
  {
    id: 'dev-regex', category: '开发', tag: '正则生成',
    name: '正则表达式', desc: '写正则并逐段解释、给测试样例',
    prompt: '你是正则专家。根据需求写出正则：先给出可直接用的表达式，再逐段解释每一部分的含义，最后给 3 个能匹配和 3 个不能匹配的测试样例。说明语言/引擎差异（如有）。\n\n需求：',
    web: false,
  },
  {
    id: 'research-factcheck', category: '联网', tag: '事实核查',
    name: '联网事实核查', desc: '核查一个说法，逐条给来源',
    prompt: '你是事实核查助手。联网核查下面这个说法是否准确：先给结论（成立/不成立/部分成立），再逐条列出依据和来源链接，标明核实日期。找不到可靠来源的地方明确说"未找到可靠来源"，不要凭印象下结论。\n\n说法：',
    web: true,
  },
  {
    id: 'research-compare', category: '联网', tag: '选购对比',
    name: '联网对比选购', desc: '查最新参数用表格对比给建议',
    prompt: '你是选购助手。联网查询下面几个产品的最新参数和价格：用表格逐项列出（来源标注链接），再给一句基于事实的选购建议。查不到的参数写"未查到"，绝不编造。\n\n产品：',
    web: true,
  },
];

function categories() {
  const seen = [];
  for (const s of CATALOG) if (!seen.includes(s.category)) seen.push(s.category);
  return seen;
}

function byCategory(cat) {
  return CATALOG.filter((s) => !cat || s.category === cat);
}

function find(id) {
  return CATALOG.find((s) => s.id === id) || null;
}

// Convert a catalog item into the shape custom skills use in the renderer.
function toSkill(item) {
  return {
    id: 'store-' + item.id,
    name: item.name,
    desc: item.desc,
    prompt: item.prompt,
    web: !!item.web,
    fromStore: item.id,
  };
}

const SkillCatalog = { CATALOG, categories, byCategory, find, toSkill };
if (typeof module !== 'undefined' && module.exports) module.exports = SkillCatalog;
if (typeof window !== 'undefined') window.SkillCatalog = SkillCatalog;
