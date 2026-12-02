import json
from urllib.parse import urlencode, urlparse
from urllib.request import urlopen

from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as expected

import native_safari as safari


POST_PATH = "/posts/1"
COMMENTS_PATH = "/api/posts/1/comments"
OWN_COMMENT = "삭제 확인용 본인 댓글"
OTHER_COMMENT = "유지되어야 하는 다른 학생 댓글"
DENIED_COMMENT = "권한 거절 검증용 댓글"
safari.DETAIL_URL = f"{safari.ORIGIN}{POST_PATH}"


def fixture_evidence():
    origin = urlparse(safari.ORIGIN)
    assert origin.hostname in {"localhost", "127.0.0.1", "::1"}, "Fixture must be local"
    with urlopen(f"{safari.ORIGIN}/__qa_backend_evidence", timeout=5) as response:
        return json.load(response)


def login(driver, wait, role):
    driver.get(f"{safari.ORIGIN}/login?{urlencode({'next': POST_PATH})}")
    wait.until(
        expected.visibility_of_element_located((By.CSS_SELECTOR, 'input[name="email"]'))
    ).send_keys(f"safari-fixture-{role}@syuin.ac.kr")
    driver.find_element(By.CSS_SELECTOR, 'input[name="password"]').send_keys(
        "browser-fixture-only"
    )
    wait.until(
        expected.element_to_be_clickable(safari.text_element("로그인", "button"))
    ).click()
    wait.until(expected.url_to_be(safari.DETAIL_URL))
    wait.until(expected.visibility_of_element_located(safari.POST_TITLE))
    cookie = driver.get_cookie("JSESSIONID")
    assert cookie and cookie["httpOnly"], "Expected an HttpOnly fixture session"


def delete_requests():
    return [
        request
        for request in fixture_evidence()["requests"]
        if request["method"] == "DELETE"
    ]


def row_locator(comment):
    return (By.XPATH, f'//li[.//p[normalize-space(.)="{comment}"]]')


def open_delete(driver, wait, comment, report):
    row = row_locator(comment)[1]
    opener = (By.XPATH, f'{row}//button[@aria-label="내 댓글 더보기"]')
    safari.check_action(driver, wait, opener, "댓글 삭제", report)
    return wait.until(expected.visibility_of_element_located(safari.COMMENT_DIALOG))


def owner_clipboard_and_delete(driver, wait, report):
    login(driver, wait, "owner")
    report["login"] = "Form login, HttpOnly fixture cookie, authenticated detail"
    report["clipboard"] = {}
    safari.clipboard_success(driver, wait, report["clipboard"])
    safari.read_page_evidence(driver, report["clipboard"])
    row = wait.until(expected.visibility_of_element_located(row_locator(OWN_COMMENT)))
    safari.monitor_page(driver)
    dialog = open_delete(driver, wait, OWN_COMMENT, report)
    driver.save_screenshot(str(safari.EVIDENCE / "api-delete-confirm.png"))
    dialog.find_element(By.XPATH, './/button[normalize-space(.)="돌아가기"]').click()
    wait.until(expected.invisibility_of_element_located(safari.COMMENT_DIALOG))
    assert row.is_displayed() and not delete_requests()
    report["cancelKeptCommentWithoutRequest"] = True

    dialog = open_delete(driver, wait, OWN_COMMENT, report)
    dialog.find_element(By.XPATH, './/button[normalize-space(.)="댓글 삭제"]').click()
    wait.until(expected.staleness_of(row))
    report["notice"] = wait.until(
        expected.visibility_of_element_located(safari.text_element("댓글이 삭제됐어요.", "p"))
    ).text
    driver.save_screenshot(str(safari.EVIDENCE / "api-delete-success.png"))
    safari.read_page_evidence(driver, report)

    requests = delete_requests()
    assert len(requests) == 1, requests
    deletion = requests[0]
    assert deletion["path"] == f"{COMMENTS_PATH}/21" and deletion["status"] == 204, deletion
    assert deletion["session"] == "owner" and deletion["csrfMatched"], deletion
    assert not deletion["hasRequestBody"], deletion
    report["confirmedRequest"] = deletion

    driver.refresh()
    wait.until(expected.visibility_of_element_located(row_locator(OTHER_COMMENT)))
    assert not driver.find_elements(*row_locator(OWN_COMMENT))
    report["reloadLeftCommentHidden"] = True
    safari.monitor_page(driver)


def visitor_delete_denied(driver, wait, report):
    driver.delete_all_cookies()
    login(driver, wait, "visitor")
    other_row = wait.until(expected.visibility_of_element_located(row_locator(OTHER_COMMENT)))
    assert not other_row.find_elements(*safari.OPEN_COMMENT_MENU)
    safari.monitor_page(driver)
    report["expectedHttpErrors"] = [{"url": f"{safari.ORIGIN}{COMMENTS_PATH}/23", "status": 403}]
    dialog = open_delete(driver, wait, DENIED_COMMENT, report)
    dialog.find_element(By.XPATH, './/button[normalize-space(.)="댓글 삭제"]').click()
    report["notice"] = wait.until(
        expected.visibility_of_element_located(
            (By.XPATH, '//*[@role="alert"][contains(., "댓글을 이용할 권한이 없어요")]')
        )
    ).text
    assert driver.find_element(*row_locator(DENIED_COMMENT)).is_displayed()
    report["rejectedCommentKept"] = True
    driver.save_screenshot(str(safari.EVIDENCE / "api-delete-denied.png"))

    requests = delete_requests()
    assert len(requests) == 2, requests
    denial = requests[1]
    assert denial["path"] == f"{COMMENTS_PATH}/23" and denial["status"] == 403, denial
    assert denial["responseError"] == "COMMENT_FORBIDDEN", denial
    assert denial["session"] == "visitor" and denial["csrfMatched"], denial
    assert not denial["hasRequestBody"], denial
    report["confirmedRequest"] = denial
    evidence = fixture_evidence()
    assert not evidence["unknown"], evidence["unknown"]
    assert {
        row["commentId"]: row["isDeleted"] for row in evidence["rows"]
    } == {"21": True, "22": False, "23": False}
    report["fixtureStoredExpectedRows"] = True


if __name__ == "__main__":
    safari.main(
        tests=(owner_clipboard_and_delete, visitor_delete_denied),
        data="Two fake users and comments served over real localhost HTTP",
        report_name="safari-http-report.json",
    )
