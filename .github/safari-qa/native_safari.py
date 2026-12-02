import json
import os
import platform
import subprocess
import traceback
from pathlib import Path

from selenium import webdriver
from selenium.webdriver import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support import expected_conditions as expected
from selenium.webdriver.support.ui import WebDriverWait


ORIGIN = os.environ.get("QA_BASE_URL", "http://localhost:3124")
EVIDENCE = Path(os.environ.get("QA_EVIDENCE_DIR", "safari-evidence"))
DETAIL_URL = f"{ORIGIN}/post-detail-preview?postId=preview-6"
POST_TITLE = (By.CSS_SELECTOR, "h1#post-title")
OPEN_POST_MENU = (By.CSS_SELECTOR, 'button[aria-label="더보기"]')
OPEN_COMMENT_MENU = (By.CSS_SELECTOR, 'button[aria-label="내 댓글 더보기"]')
COMMENT_DIALOG = (By.CSS_SELECTOR, "dialog[open]")


def text_element(text, tag="*"):
    return (By.XPATH, f'//{tag}[normalize-space(.)="{text}"]')


def monitor_page(driver):
    driver.execute_script(
        """
        window.qaEvidence = { events: [], errors: [], writes: [] };
        for (const type of ["pointerdown", "mousedown", "focusout", "mouseup", "click"]) {
          document.addEventListener(type, (event) => {
            const control = event.target.closest?.('[role="menuitem"], [aria-haspopup="menu"]');
            if (!control) return;
            window.qaEvidence.events.push({
              type,
              label: control.getAttribute("aria-label") || control.textContent.trim(),
              relatedTarget: event.relatedTarget?.nodeName ?? null,
              trusted: event.isTrusted,
              active: navigator.userActivation?.isActive ?? null,
            });
          }, true);
        }
        window.addEventListener("error", (event) => {
          window.qaEvidence.errors.push(event.message || event.target?.src || event.target?.href || "Resource error");
        }, true);
        window.addEventListener("unhandledrejection", (event) => {
          window.qaEvidence.errors.push(String(event.reason));
        });
        const originalError = console.error;
        console.error = (...args) => {
          window.qaEvidence.errors.push(args.map(String).join(" "));
          originalError.apply(console, args);
        };
        """
    )


def check_action(driver, wait, opener, label, report):
    wait.until(expected.element_to_be_clickable(opener)).click()
    button = wait.until(
        expected.element_to_be_clickable(
            (By.XPATH, f'//button[@role="menuitem"][normalize-space(.)="{label}"]')
        )
    )
    driver.execute_script(
        'arguments[0].scrollIntoView({block: "nearest"});', button
    )
    report["hitTest"] = driver.execute_script(
        """
        const button = arguments[0];
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { hit: button.contains(hit), pointerEvents: getComputedStyle(button).pointerEvents };
        """,
        button,
    )
    assert report["hitTest"] == {"hit": True, "pointerEvents": "auto"}
    ActionChains(driver).click(button).perform()
    events = driver.execute_script("return window.qaEvidence.events")
    assert any(
        event["type"] == "click" and event["label"] == label and event["trusted"]
        for event in events
    ), f"Native click did not reach {label}: {events}"


def open_detail(driver, wait):
    driver.get(DETAIL_URL)
    title = wait.until(expected.visibility_of_element_located(POST_TITLE)).text
    monitor_page(driver)
    return title


def clipboard_success(driver, wait, report):
    source_title = open_detail(driver, wait)
    report["secureContext"] = driver.execute_script("return window.isSecureContext")
    assert report["secureContext"]
    seed = subprocess.run(
        ["/usr/bin/pbcopy"], input="Safari QA sentinel", text=True, capture_output=True
    )
    report["seededNativeClipboard"] = seed.returncode == 0

    check_action(driver, wait, OPEN_POST_MENU, "링크 복사", report)
    report["notice"] = wait.until(
        expected.visibility_of_element_located(text_element("링크를 복사했어요.", "p"))
    ).text
    driver.save_screenshot(str(EVIDENCE / "clipboard-success.png"))

    paste = subprocess.run(["/usr/bin/pbpaste"], text=True, capture_output=True)
    clipboard = paste.stdout if paste.returncode == 0 else ""
    report["pasteMethod"] = "macOS pbpaste"
    if clipboard != DETAIL_URL:
        field = driver.execute_script(
            """
            const input = document.createElement("input");
            input.setAttribute("aria-label", "Safari clipboard paste target");
            input.style.cssText = "position:fixed;top:8px;left:8px;width:460px;z-index:99999";
            document.body.append(input);
            return input;
            """
        )
        field.click()
        ActionChains(driver).key_down(Keys.COMMAND).send_keys("v").key_up(
            Keys.COMMAND
        ).perform()
        clipboard = WebDriverWait(driver, 3).until(
            lambda _: field.get_property("value")
        )
        report["pasteMethod"] = "Safari Command+V"
        driver.save_screenshot(str(EVIDENCE / "clipboard-paste.png"))

    report["copiedUrl"] = clipboard
    assert clipboard == DETAIL_URL, f"Clipboard has {clipboard!r}"
    source_tab = driver.current_window_handle
    driver.switch_to.new_window("tab")
    try:
        driver.get(clipboard)
        report["newTabUrl"] = driver.current_url
        report["newTabPost"] = wait.until(
            expected.visibility_of_element_located(POST_TITLE)
        ).text
        assert report["newTabUrl"] == DETAIL_URL
        assert report["newTabPost"] == source_title
        driver.save_screenshot(str(EVIDENCE / "copied-link-new-tab.png"))
    finally:
        driver.close()
        driver.switch_to.window(source_tab)


def clipboard_denied(driver, wait, report):
    open_detail(driver, wait)
    driver.execute_script(
        """
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          value: (url) => {
            window.qaEvidence.writes.push({url, active: navigator.userActivation?.isActive ?? null});
            return Promise.reject(new DOMException("Fixture rejection", "NotAllowedError"));
          },
        });
        """
    )
    check_action(driver, wait, OPEN_POST_MENU, "링크 복사", report)
    report["notice"] = wait.until(
        expected.visibility_of_element_located(
            (By.XPATH, '//p[contains(., "링크를 복사하지 못했어요")]')
        )
    ).text
    report["simulatedRejection"] = True
    driver.save_screenshot(str(EVIDENCE / "clipboard-denied.png"))


def comment_delete(driver, wait, report):
    driver.get(f"{ORIGIN}/comments-preview")
    opener = wait.until(expected.element_to_be_clickable(OPEN_COMMENT_MENU))
    own_row = opener.find_element(By.XPATH, "ancestor::li[1]")
    other_row = own_row.find_element(By.XPATH, "preceding-sibling::li[1]")
    assert not other_row.find_elements(*OPEN_COMMENT_MENU)
    monitor_page(driver)

    check_action(driver, wait, OPEN_COMMENT_MENU, "댓글 삭제", report)
    dialog = wait.until(expected.visibility_of_element_located(COMMENT_DIALOG))
    driver.save_screenshot(str(EVIDENCE / "delete-confirm.png"))
    dialog.find_element(By.XPATH, './/button[normalize-space(.)="돌아가기"]').click()
    wait.until(expected.invisibility_of_element_located(COMMENT_DIALOG))
    assert own_row.is_displayed()
    report["cancelKeptComment"] = True

    check_action(driver, wait, OPEN_COMMENT_MENU, "댓글 삭제", report)
    dialog = wait.until(expected.visibility_of_element_located(COMMENT_DIALOG))
    dialog.find_element(By.XPATH, './/button[normalize-space(.)="댓글 삭제"]').click()
    wait.until(expected.invisibility_of_element_located(COMMENT_DIALOG))
    wait.until(expected.staleness_of(own_row))
    report["notice"] = wait.until(
        expected.visibility_of_element_located(text_element("댓글이 삭제됐어요.", "p"))
    ).text
    assert other_row.is_displayed()
    assert not driver.find_elements(*OPEN_COMMENT_MENU)
    report["otherCommentKept"] = True
    driver.save_screenshot(str(EVIDENCE / "delete-success.png"))


def read_page_evidence(driver, report):
    page = driver.execute_script(
        """
        return {
          observed: window.qaEvidence || null,
          availableResourceStatuses: performance.getEntriesByType("resource")
            .filter(item => item.responseStatus)
            .map(item => ({url: item.name, status: item.responseStatus})),
        };
        """
    )
    report["page"] = page
    assert page["observed"] is not None
    assert not page["observed"]["errors"], page["observed"]["errors"]
    expected_failures = report.get("expectedHttpErrors", [])
    unexpected = [
        item
        for item in page["availableResourceStatuses"]
        if item["status"] >= 400 and item not in expected_failures
    ]
    assert not unexpected, unexpected


def main(
    tests=(clipboard_success, clipboard_denied, comment_delete),
    data="Local post and comment demonstration fixtures",
    report_name="safari-report.json",
):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    report = {
        "method": "Branded Safari via Apple's SafariDriver on GitHub-hosted macOS",
        "data": data,
        "platform": platform.platform(),
        "sourceCommit": os.environ.get("QA_SOURCE_COMMIT"),
        "workflowCommit": os.environ.get("QA_WORKFLOW_COMMIT"),
        "checks": {},
    }
    driver = None
    try:
        driver = webdriver.Safari()
        driver.set_page_load_timeout(30)
        driver.set_window_rect(x=0, y=0, width=1200, height=900)
        report["browser"] = driver.capabilities["browserName"]
        report["version"] = driver.capabilities["browserVersion"]
        report["userAgent"] = driver.execute_script("return navigator.userAgent")
        assert report["browser"].lower() == "safari", report["browser"]
        wait = WebDriverWait(driver, 12)
        for test in tests:
            result = report["checks"][test.__name__] = {}
            try:
                test(driver, wait, result)
                read_page_evidence(driver, result)
                result["passed"] = True
            except Exception:
                result["passed"] = False
                result["error"] = traceback.format_exc()
                try:
                    driver.save_screenshot(str(EVIDENCE / f"{test.__name__}-failed.png"))
                    read_page_evidence(driver, result)
                except Exception:
                    result["captureError"] = traceback.format_exc()
    except Exception:
        report["driverError"] = traceback.format_exc()
    finally:
        content = json.dumps(report, ensure_ascii=False, indent=2)
        (EVIDENCE / report_name).write_text(content + "\n", encoding="utf-8")
        print(content)
        if driver:
            driver.quit()

    if "driverError" in report or not all(check["passed"] for check in report["checks"].values()):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
