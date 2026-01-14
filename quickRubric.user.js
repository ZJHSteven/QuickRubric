// ==UserScript==
// @name         QuickRubric Auto Runner
// @namespace    http://tampermonkey.net/
// @version      0.1.0
// @description  自动选择第一项 + 滑块拉到最大 + 提交 + 下一位教师
// @match        https://jpv2-2.mycospxk.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * 文件作用：
 * 1) 自动完成“选择第一项、滑块拉到最大、提交、下一位教师”的批量评测流程。
 * 2) 通过轮询与等待，避免页面尚未渲染完成就操作导致失败。
 * 3) 把异常、日志与主流程分离，便于初学者理解与排查。
 *
 * 主要流程：
 * A. 识别是否处于可操作页面。
 * B. 若已出现“下一位教师”弹窗按钮，则直接点击进入下一位。
 * C. 否则选择所有题目的第一个选项，拉满滑块，再点击提交。
 * D. 等待弹窗出现，点击“下一位教师”，进入下一轮。
 */

(function () {
    'use strict'; // 启用严格模式，提前暴露潜在错误，避免隐式全局变量。

    const CONFIG = { // 统一配置入口，便于集中修改与理解。
        loopIntervalMs: 1500, // 主循环轮询间隔（毫秒），太短会频繁操作，太长会显得慢。
        pollIntervalMs: 200, // 等待元素出现时的轮询间隔（毫秒）。
        afterFillWaitMs: 200, // 选项与滑块设置后的小等待，给页面状态更新留时间。
        afterNextWaitMs: 800, // 点击“下一位教师”后等待的时间，避免新页面未加载完成。
        waitNextTimeoutMs: 12000, // 等待“下一位教师”出现的最大超时时间。
        sliderFallbackMax: 30, // 如果无法读取最大值，默认拉到 30。
        selectors: { // 关键元素的选择器集合。
            radioGroup: '.ant-radio-group', // 单个题目的选项容器（Ant Design 组件）。
            sliderHandle: '.ant-slider-handle[role="slider"]', // 滑块手柄，用于读取最大值。
            sliderInput: 'input.ant-input-number-input', // 滑块对应的数字输入框。
        }, // 选择器集合结束。
        textTargets: { // 通过文字定位按钮的目标文本。
            submit: '提交', // 提交按钮的文字。
            nextTeacher: '下一位教师', // 弹窗里的下一位教师按钮文字。
        }, // 文本目标结束。
    }; // 配置对象结束。

    const STATE = { // 运行时状态集中管理。
        isBusy: false, // 防止并发执行导致重复点击。
        lastRunAt: 0, // 记录最近一次执行时间，便于日志或节流判断。
    }; // 状态对象结束。

    function logInfo(message) { // 统一信息日志接口，主流程只调用这个方法。
        console.log(`[QuickRubric] ${message}`); // 控制台输出带前缀，方便过滤。
    } // 信息日志函数结束。

    function logError(stepName, error) { // 统一错误日志接口，便于定位具体步骤。
        console.error(`[QuickRubric][${stepName}]`, error); // 输出步骤名与错误对象。
    } // 错误日志函数结束。

    function safeRun(stepName, action) { // 同步步骤安全执行器，隔离异常处理。
        try { // 尝试执行主逻辑，避免异常打断整个脚本。
            return action(); // 执行并返回结果。
        } catch (error) { // 捕获异常，统一交给错误处理接口。
            logError(stepName, error); // 打印错误，方便调试。
            return null; // 返回空值，提示调用方本次失败。
        } // try/catch 结束。
    } // safeRun 结束。

    async function safeRunAsync(stepName, action) { // 异步步骤安全执行器，隔离异常处理。
        try { // 尝试执行异步逻辑。
            return await action(); // 等待异步结果并返回。
        } catch (error) { // 捕获异步异常。
            logError(stepName, error); // 统一错误输出。
            return null; // 返回空值，提示失败。
        } // try/catch 结束。
    } // safeRunAsync 结束。

    function sleep(ms) { // 等待工具函数，避免频繁操作页面。
        return new Promise((resolve) => { // 返回 Promise，方便 async/await。
            setTimeout(resolve, ms); // 到时间后触发 resolve。
        }); // Promise 构造结束。
    } // sleep 结束。

    function normalizeText(text) { // 统一文本格式，便于精确匹配按钮文字。
        return String(text || '').replace(/\s+/g, ''); // 去掉空白并转成字符串。
    } // normalizeText 结束。

    function findElementByText(selector, targetText) { // 根据选择器与文本查找元素。
        const normalizedTarget = normalizeText(targetText); // 预先规范化目标文本。
        const candidates = Array.from(document.querySelectorAll(selector)); // 收集所有候选元素。
        const matched = candidates.find((element) => { // 遍历查找第一个匹配项。
            return normalizeText(element.textContent) === normalizedTarget; // 只接受完全匹配。
        }); // find 结束。
        return matched || null; // 统一返回元素或 null。
    } // findElementByText 结束。

    function waitForElement(getter, timeoutMs, intervalMs) { // 轮询等待元素出现的工具函数。
        const startTime = Date.now(); // 记录开始时间，便于计算超时。
        return new Promise((resolve) => { // 返回 Promise，方便 await。
            const timer = setInterval(() => { // 定时轮询获取元素。
                const element = getter(); // 调用 getter 获取当前元素。
                if (element) { // 若已出现元素。
                    clearInterval(timer); // 先停止轮询。
                    resolve(element); // 返回找到的元素。
                    return; // 提前结束本次回调。
                } // 找到元素的分支结束。
                if (Date.now() - startTime > timeoutMs) { // 判断是否超时。
                    clearInterval(timer); // 停止轮询。
                    resolve(null); // 超时返回 null。
                } // 超时分支结束。
            }, intervalMs); // 设置轮询间隔。
        }); // Promise 结束。
    } // waitForElement 结束。

    function isTaskPageReady() { // 判断页面是否具备执行条件。
        const hasRadioGroup = document.querySelector(CONFIG.selectors.radioGroup); // 是否存在题目选项。
        const hasSubmitButton = findSubmitButton(); // 是否存在提交按钮。
        return Boolean(hasRadioGroup && hasSubmitButton); // 两者都存在才认为可执行。
    } // isTaskPageReady 结束。

    function getRadioGroups() { // 获取所有题目的选项组。
        return Array.from(document.querySelectorAll(CONFIG.selectors.radioGroup)); // 统一转为数组便于遍历。
    } // getRadioGroups 结束。

    function selectFirstOptionInGroup(groupElement) { // 为单个题目选择第一项。
        const alreadyChecked = groupElement.querySelector('input[type="radio"]:checked'); // 检查是否已有选择。
        if (alreadyChecked) { // 若已有选项，直接跳过。
            return { changed: false, reason: 'already-checked' }; // 返回未变更原因。
        } // 已选分支结束。
        const preferred = groupElement.querySelector('input[type="radio"][value="1"]'); // 优先找 value=1 的选项。
        const fallback = groupElement.querySelector('input[type="radio"]'); // 若找不到则退回第一个选项。
        const target = preferred || fallback; // 选择最终目标。
        if (!target) { // 若没有任何选项。
            return { changed: false, reason: 'no-radio' }; // 返回失败原因。
        } // 无选项分支结束。
        const clickable = target.closest('label') || target; // 优先点击 label，避免某些框架拦截。
        clickable.click(); // 触发点击，模拟用户操作。
        return { changed: true }; // 返回成功标记。
    } // selectFirstOptionInGroup 结束。

    function selectAllFirstOptions() { // 为所有题目选择第一项。
        const groups = getRadioGroups(); // 获取全部题目。
        if (groups.length === 0) { // 若没有题目。
            return { changed: false, reason: 'no-groups' }; // 返回失败原因。
        } // 无题目分支结束。
        let changedCount = 0; // 统计本次点击数量。
        groups.forEach((groupElement) => { // 遍历每个题目。
            const result = selectFirstOptionInGroup(groupElement); // 选择该题的第一项。
            if (result.changed) { // 如果本题确实发生了点击。
                changedCount += 1; // 计数加一。
            } // 点击分支结束。
        }); // 遍历结束。
        return { changed: changedCount > 0, count: changedCount }; // 返回统计结果。
    } // selectAllFirstOptions 结束。

    function getSliderMaxValue() { // 获取滑块最大值。
        const handle = document.querySelector(CONFIG.selectors.sliderHandle); // 通过滑块手柄读取属性。
        const attrMax = handle ? handle.getAttribute('aria-valuemax') : null; // 读取最大值属性。
        const parsedMax = attrMax ? Number(attrMax) : Number.NaN; // 解析为数字。
        if (!Number.isNaN(parsedMax)) { // 如果解析成功。
            return parsedMax; // 使用页面真实最大值。
        } // 解析成功分支结束。
        return CONFIG.sliderFallbackMax; // 解析失败时使用默认值。
    } // getSliderMaxValue 结束。

    function setNativeInputValue(inputElement, value) { // 通过原生 setter 设置输入值，兼容 React/AntD。
        const prototype = Object.getPrototypeOf(inputElement); // 获取原型对象。
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value'); // 获取 value 的原生 setter。
        if (descriptor && descriptor.set) { // 若存在原生 setter。
            descriptor.set.call(inputElement, String(value)); // 使用原生 setter 触发框架监听。
        } else { // 若不存在 setter，则直接赋值。
            inputElement.value = String(value); // 兜底赋值。
        } // setter 判断结束。
        inputElement.dispatchEvent(new Event('input', { bubbles: true })); // 触发 input 事件让框架更新。
        inputElement.dispatchEvent(new Event('change', { bubbles: true })); // 触发 change 事件让框架更新。
        inputElement.blur(); // 主动失焦，部分输入框需要失焦才生效。
    } // setNativeInputValue 结束。

    function setAllSlidersToMax() { // 将页面上所有滑块拉到最大。
        const inputs = Array.from(document.querySelectorAll(CONFIG.selectors.sliderInput)); // 收集所有数字输入框。
        if (inputs.length === 0) { // 若找不到任何输入框。
            return { changed: false, reason: 'no-slider-input' }; // 返回失败原因。
        } // 无输入框分支结束。
        const maxValue = getSliderMaxValue(); // 读取最大值。
        inputs.forEach((inputElement) => { // 遍历每个滑块输入框。
            setNativeInputValue(inputElement, maxValue); // 设置为最大值。
        }); // 遍历结束。
        return { changed: true, count: inputs.length, maxValue }; // 返回操作结果。
    } // setAllSlidersToMax 结束。

    function findSubmitButton() { // 查找“提交”按钮。
        const byText = findElementByText('button', CONFIG.textTargets.submit); // 优先按文本精确匹配。
        if (byText) { // 如果按文本找到了。
            return byText; // 直接返回。
        } // 文本查找分支结束。
        const fallback = document.querySelector('.index_submitContext-2sWC_ button'); // 备用选择器定位提交按钮。
        return fallback || null; // 返回按钮或 null。
    } // findSubmitButton 结束。

    function findNextTeacherButton() { // 查找“下一位教师”按钮。
        const byText = findElementByText('span', CONFIG.textTargets.nextTeacher); // 按文本精确匹配弹窗按钮。
        if (byText) { // 如果按文本找到了。
            return byText; // 直接返回。
        } // 文本查找分支结束。
        const fallback = document.querySelector('.TaskMainContent_next_btn-3Z7bS'); // 备用选择器定位弹窗按钮。
        return fallback || null; // 返回按钮或 null。
    } // findNextTeacherButton 结束。

    async function clickNextTeacherIfPresent() { // 若弹窗已出现则点击下一位教师。
        const nextButton = findNextTeacherButton(); // 先尝试立即找到。
        if (!nextButton) { // 未找到则直接返回失败。
            return { clicked: false, reason: 'not-found' }; // 返回未点击原因。
        } // 未找到分支结束。
        nextButton.click(); // 点击按钮。
        await sleep(CONFIG.afterNextWaitMs); // 等待页面进入下一位。
        return { clicked: true }; // 返回点击成功。
    } // clickNextTeacherIfPresent 结束。

    async function waitForNextTeacherAndClick() { // 提交后等待弹窗并点击“下一位教师”。
        const nextButton = await waitForElement( // 等待弹窗按钮出现。
            () => findNextTeacherButton(), // 轮询的获取逻辑。
            CONFIG.waitNextTimeoutMs, // 超时时间。
            CONFIG.pollIntervalMs, // 轮询间隔。
        ); // waitForElement 结束。
        if (!nextButton) { // 若等待超时。
            return { clicked: false, reason: 'timeout' }; // 返回超时原因。
        } // 超时分支结束。
        nextButton.click(); // 点击下一位教师。
        await sleep(CONFIG.afterNextWaitMs); // 等待页面切换。
        return { clicked: true }; // 返回成功标记。
    } // waitForNextTeacherAndClick 结束。

    async function runOnce() { // 执行一轮“选择-滑块-提交-下一位”的流程。
        const nextResult = await clickNextTeacherIfPresent(); // 如果弹窗已存在，优先点击下一位。
        if (nextResult.clicked) { // 若已点击下一位。
            logInfo('检测到弹窗，已点击下一位教师'); // 输出提示信息。
            return; // 结束本轮，等待下一次轮询。
        } // 已点击分支结束。

        const optionResult = selectAllFirstOptions(); // 选择所有题目第一项。
        if (!optionResult.changed) { // 若未发生选择。
            logInfo(`未选择任何选项：${optionResult.reason || 'unknown'}`); // 输出原因，辅助排查。
        } // 未选择分支结束。

        const sliderResult = setAllSlidersToMax(); // 将滑块拉到最大。
        if (!sliderResult.changed) { // 若未能设置滑块。
            logInfo(`未设置滑块：${sliderResult.reason || 'unknown'}`); // 输出原因。
        } // 未设置分支结束。

        await sleep(CONFIG.afterFillWaitMs); // 等待页面内部状态刷新。

        const submitButton = findSubmitButton(); // 查找提交按钮。
        if (!submitButton) { // 若没找到提交按钮。
            logInfo('未找到提交按钮，跳过本轮'); // 输出提示。
            return; // 结束本轮。
        } // 未找到分支结束。

        submitButton.click(); // 点击提交按钮。
        logInfo('已点击提交，等待弹窗出现'); // 输出提示。

        const clickResult = await waitForNextTeacherAndClick(); // 等待弹窗并点击下一位。
        if (!clickResult.clicked) { // 若未点击成功。
            logInfo(`等待下一位教师超时或失败：${clickResult.reason || 'unknown'}`); // 输出原因。
        } // 未点击成功分支结束。
    } // runOnce 结束。

    async function mainLoop() { // 主循环控制器，保证单线程执行。
        if (STATE.isBusy) { // 若已有任务在执行。
            return; // 直接返回避免并发。
        } // 忙碌分支结束。
        if (!isTaskPageReady()) { // 若页面尚不可操作。
            return; // 直接返回等待下一次轮询。
        } // 页面不可操作分支结束。
        STATE.isBusy = true; // 标记为忙碌，阻止并发。
        STATE.lastRunAt = Date.now(); // 记录本次开始时间。
        await safeRunAsync('main-loop', async () => { // 使用统一异常处理包装主流程。
            await runOnce(); // 执行一轮自动化流程。
        }); // safeRunAsync 结束。
        STATE.isBusy = false; // 释放忙碌标记。
    } // mainLoop 结束。

    function start() { // 启动脚本主入口。
        logInfo('脚本已启动，等待页面渲染'); // 输出启动日志。
        setInterval(() => { // 使用定时器定期执行主循环。
            safeRun('tick', () => { // 每次 tick 都使用错误隔离。
                mainLoop(); // 执行主循环（异步函数内部自行处理）。
            }); // safeRun 结束。
        }, CONFIG.loopIntervalMs); // 定时器间隔使用配置值。
    } // start 结束。

    start(); // 立即启动脚本。
})(); // IIFE 结束，避免污染全局作用域。
