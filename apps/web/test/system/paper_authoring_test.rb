require "application_system_test_case"

class PaperAuthoringTest < ApplicationSystemTestCase
  test "paper keeps selection and undo through Source and saves Markdown" do
    document = Document.create!(title: "Shadow", source: "# Shadow\n\nA **tree** of height $h$.")
    visit edit_document_path(document, editor_mode: "visual", canvas: "1")
    assert_selector ".cm-editor[data-paper-ready] math"
    assert_no_selector ".document-page"
    page.execute_script(<<~JS)
      const editor = document.querySelector(".source-field").editorController
      const start = editor.value.indexOf("tree")
      editor.setSelectionRange(start, start + 4)
      editor.focus()
    JS
    assert_selector ".cm-live-active-syntax", text: "**"
    page.driver.browser.action.send_keys("cedar").perform
    assert_selector ".cm-content", text: "cedar"
    click_button "Source", exact: true
    assert_selector ".document-page", wait: 10
    find(".cm-content").send_keys([:control, "z"])
    assert_selector ".cm-content", text: "tree"
    click_button "Visual", exact: true
    assert_selector ".cm-editor[data-paper-ready] math"
    find(".cm-content").send_keys([:control, "y"])
    assert_selector ".cm-content", text: "cedar"
    assert_selector "[data-autosave-target=status]", text: "Saved", wait: 10
    assert_equal "# Shadow\n\nA **cedar** of height $h$.", document.reload.source
  end

  test "a slide canvas wraps each slide and supports explicit zoom" do
    presentation = Presentation.create!(title: "Sunlight", source: "# Sunlight\n\nA field study\n\n---\n\n# Shadow")
    visit edit_presentation_path(presentation, editor_mode: "visual", canvas: "1")
    assert_selector ".cm-paper-slide", count: 2
    assert_selector ".cm-paper-slide .cm-paper-block", text: "A field study"
    find("select[aria-label='Canvas zoom']").select("75%")
    assert_in_delta 960, page.evaluate_script('document.querySelector(".cm-paper-slide").getBoundingClientRect().width'), 1
  end
end
