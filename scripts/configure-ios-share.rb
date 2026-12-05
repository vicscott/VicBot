require "xcodeproj"

project_path, bundle_id, app_group, version, build_number = ARGV
project = Xcodeproj::Project.open(project_path)
app = project.targets.find { |target| target.name == "App" }
raise "App target missing from Capacitor project" unless app

app_dir = project.main_group["App"]
raise "App group missing from Capacitor project" unless app_dir
share_dir = project.main_group["Share"] || project.main_group.new_group("Share", "Share")
share = project.targets.find { |target| target.name == "VicBotShare" }
share ||= project.new_target(:app_extension, "VicBotShare", :ios, app.deployment_target)

def add_source(target, group, filename)
  file = group.files.find { |ref| ref.path == filename } || group.new_file(filename)
  target.add_file_references([file]) unless target.source_build_phase.files_references.include?(file)
end

add_source(app, app_dir, "VicBotBridgeViewController.swift")
add_source(app, share_dir, "ShareInbox.swift")
add_source(share, share_dir, "ShareInbox.swift")
add_source(share, share_dir, "ShareViewController.swift")

app.build_configurations.each do |config|
  config.build_settings["CODE_SIGN_ENTITLEMENTS"] = "Share/Share.entitlements"
  config.build_settings["VICBOT_SHARE_GROUP"] = app_group
end

share.build_configurations.each do |config|
  config.build_settings.merge!(
    "APPLICATION_EXTENSION_API_ONLY" => "YES",
    "CODE_SIGN_ENTITLEMENTS" => "Share/Share.entitlements",
    "CODE_SIGN_STYLE" => "Automatic",
    "INFOPLIST_FILE" => "Share/Share-Info.plist",
    "PRODUCT_BUNDLE_IDENTIFIER" => "#{bundle_id}.share",
    "PRODUCT_NAME" => "$(TARGET_NAME)",
    "VICBOT_SHARE_GROUP" => app_group,
    "SKIP_INSTALL" => "YES",
    "SWIFT_VERSION" => "5.0",
    "TARGETED_DEVICE_FAMILY" => "1,2",
    "MARKETING_VERSION" => version,
    "CURRENT_PROJECT_VERSION" => build_number
  )
end

attributes = project.root_object.attributes["TargetAttributes"] ||= {}
[app, share].each do |target|
  target_attributes = attributes[target.uuid] ||= {}
  capabilities = target_attributes["SystemCapabilities"] ||= {}
  capabilities["com.apple.ApplicationGroups.iOS"] = { "enabled" => 1 }
end

app.add_dependency(share) unless app.dependencies.any? { |dep| dep.target == share }
embed = app.copy_files_build_phases.find { |phase| phase.name == "Embed App Extensions" }
embed ||= app.new_copy_files_build_phase("Embed App Extensions")
embed.dst_subfolder_spec = "13"
unless embed.files_references.include?(share.product_reference)
  entry = embed.add_file_reference(share.product_reference, true)
  entry.settings = { "ATTRIBUTES" => ["RemoveHeadersOnCopy"] }
end
project.save
