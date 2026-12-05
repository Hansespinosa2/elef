# Be sure to restart your server when you modify this file.

# Define an application-wide content security policy.
# See the Securing Rails Applications Guide for more information:
# https://guides.rubyonrails.org/security.html#content-security-policy-header

require "securerandom"

Rails.application.configure do
  config.content_security_policy do |policy|
    policy.default_src :none
    policy.base_uri :none
    policy.connect_src :self
    policy.font_src :self, :data
    policy.form_action :self
    policy.frame_ancestors :self
    policy.frame_src :self
    policy.img_src :self, :https, :data, :blob
    policy.manifest_src :self
    policy.media_src :self, :https, :blob
    policy.object_src :none
    policy.script_src :self, :wasm_unsafe_eval, :strict_dynamic
    policy.style_src :self, :unsafe_inline
    policy.worker_src :self, :data
  end

  config.content_security_policy_nonce_generator = ->(_request) { SecureRandom.base64(32) }
  config.content_security_policy_nonce_directives = %w[script-src]
  config.content_security_policy_nonce_auto = true
end
