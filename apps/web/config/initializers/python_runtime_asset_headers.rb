class PythonRuntimeAssetHeaders
  PYTHON_BUNDLE_PATH = %r{\A/assets/python-(?:worker|sandbox)(?:-[A-Za-z0-9_-]+)?\.js\z}
  PYTHON_RUNTIME_PATH = %r{\A/python-runtime/[A-Za-z0-9_./-]+\z}

  def initialize(app)
    @app = app
  end

  def call(env)
    status, headers, body = @app.call(env)
    path = env["PATH_INFO"].to_s
    if path.match?(PYTHON_BUNDLE_PATH) || (path.match?(PYTHON_RUNTIME_PATH) && !path.split("/").include?(".."))
      headers = headers.dup
      headers["Access-Control-Allow-Origin"] = "*"
      headers["Cross-Origin-Resource-Policy"] = "cross-origin"
    end
    [status, headers, body]
  end
end

Rails.application.config.middleware.insert_before ActionDispatch::Static, PythonRuntimeAssetHeaders
