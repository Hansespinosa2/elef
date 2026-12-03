require "application_system_test_case"

class EditorLibraryDrawerTest < ApplicationSystemTestCase
  test "sidebar controls reconnect and clean up across Turbo visits" do
    presentation = Presentation.create!(title: "Library drawer", source: "# Drawer")
    document = Document.create!(title: "Drawer destination", source: "# Destination")

    visit edit_presentation_path(presentation)
    assert_selector "#editor-library-drawer[hidden]", visible: :all

    find("#toggle-editor-library-sidebar").click
    assert_selector "#editor-library-drawer:not([hidden])"
    assert_selector "body.has-editor-library-drawer"

    if (screenshot_path = ENV["ELEF_SECURITY_SCREENSHOT"])
      FileUtils.mkdir_p(File.dirname(screenshot_path))
      page.save_screenshot(screenshot_path)
    end

    page.driver.browser.action.key_down(:control).send_keys("b").key_up(:control).perform
    assert_selector "#editor-library-drawer[hidden]", visible: :all
    refute_selector "body.has-editor-library-drawer"

    page.execute_script("Turbo.visit(arguments[0])", root_path)
    assert_current_path root_path
    assert_no_selector "#editor-library-drawer"

    page.execute_script("Turbo.visit(arguments[0])", edit_document_path(document))
    assert_current_path edit_document_path(document)
    assert_selector "#editor-library-drawer[hidden]", visible: :all
    page.driver.browser.action.key_down(:control).send_keys("b").key_up(:control).perform
    assert_selector "#editor-library-drawer:not([hidden])"
    assert_selector "body.has-editor-library-drawer"
  end
end
