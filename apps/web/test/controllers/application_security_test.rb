require "test_helper"

class ApplicationSecurityTest < ActionDispatch::IntegrationTest
  test "editor responses use a nonce-based script policy and a Stimulus drawer controller" do
    get edit_presentation_path(presentations(:one))

    assert_response :success
    policy = response.headers.fetch("Content-Security-Policy")
    assert_includes policy, "default-src 'none'"
    assert_includes policy, "base-uri 'none'"
    assert_includes policy, "worker-src 'self' data:"
    script_policy = policy[/script-src ([^;]+)/, 1]
    assert script_policy, "expected a script-src directive"
    assert_match(/'nonce-[A-Za-z0-9+\/=]+'/, script_policy)
    assert_includes script_policy, "'strict-dynamic'"
    refute_includes script_policy, "'unsafe-inline'"
    refute_includes script_policy, "'unsafe-eval'"

    assert_select 'meta[name="csp-nonce"][content]'
    assert_select 'script[type="module"]:not([src])[nonce]'
    inline_modules = css_select('script[type="module"]:not([src])').map(&:text)
    assert inline_modules.none? { |script| script.match?(/toggle-editor-library-sidebar|window\.addEventListener\(["']keydown/) },
      "editor drawer behavior must not be installed by an inline layout module"
    assert_select 'aside#editor-library-drawer[data-controller="editor-library-drawer"]'
    assert_select 'meta[name="elef-python-sandbox"][content="required"]'
  end

  test "Propshaft only exposes built package dist directories" do
    package_dist_paths = Rails.application.config.assets.paths.filter_map do |path|
      expanded = Pathname.new(path).expand_path
      expanded if expanded.to_s.include?("/packages/")
    end

    assert_not_empty package_dist_paths
    assert package_dist_paths.all? { |path| path.basename.to_s == "dist" },
      "package source and test directories must stay outside the Propshaft load path"
  end

  test "generic Active Storage endpoints are disabled" do
    route_controllers = Rails.application.routes.routes.filter_map do |route|
      route.defaults[:controller]
    end

    assert route_controllers.none? { |controller| controller.start_with?("active_storage/") },
      "blob redirect, proxy, representation, and direct-upload routes must remain unavailable"
  end

  test "Python worker bundles opt into credential-free cross-origin module loading" do
    %w[python-worker.js python-sandbox.js].each do |asset|
      get ActionController::Base.helpers.asset_path(asset)

      assert_response :success
      assert_equal "*", response.headers["Access-Control-Allow-Origin"]
      assert_equal "cross-origin", response.headers["Cross-Origin-Resource-Policy"]
      assert_nil response.headers["Access-Control-Allow-Credentials"]
    end

    get "/python-runtime/pyodide.mjs"

    assert_equal "*", response.headers["Access-Control-Allow-Origin"]
    assert_equal "cross-origin", response.headers["Cross-Origin-Resource-Policy"]
  end
end
