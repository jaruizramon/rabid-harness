This tool is one persistent Python console. A `code` string is typed into the same interpreter that already holds your objects — a Selenium driver, the current page, parsed results — and runs there. A call returning does not close the browser or clear the namespace, and nothing is relaunched.

Do not park the process to keep objects alive: no `sleep(999)`, no `while True` just to stay open. The driver survives because the kernel keeps the variable; a parked cell only blocks the console and gets backgrounded.

Iterate by typing:

```python
driver = webdriver.Chrome(); driver.get(url)   # returns; the browser stays open
html = driver.page_source
print(html[:2000])                              # inspect
SEL = "a[href*='/Empleos/Detail']"
print([a.text for a in driver.find_elements(By.CSS_SELECTOR, SEL)][:5])
```

Fix `SEL` and call again — same browser, same page, same objects.

While a long run is live, type with `live`: the loop executes it at its next `live_eval()` and returns stdout, a trailing expression value, or the traceback. `code`, `file`, and block patches are cells and wait behind a live run; `live` does not. `stop` ends a run and keeps the console, and its reply lists the objects that survived — continue from them, never re-create them. `get`/`set` move plain values.
