const { withMainApplication } = require("expo/config-plugins");

const LOAD = "    loadReactNative(this)\n";
const FLAGS = "com.facebook.react.internal.featureflags";
const OVERRIDE = `    // Late removal of a preallocated view can delete the mounted one and blank the app.
    ${FLAGS}.ReactNativeFeatureFlags.dangerouslyForceOverride(
      object : ${FLAGS}.ReactNativeNewArchitectureFeatureFlagsDefaults() {
        override fun disableViewPreallocationAndroid(): Boolean = true
      }
    )
`;

function disableViewPreallocation(source) {
  if (source.includes("disableViewPreallocationAndroid")) return source;
  if (!source.includes(LOAD)) {
    throw new Error("MainApplication no longer calls loadReactNative(this) on its own line");
  }
  return source.replace(LOAD, LOAD + OVERRIDE);
}

/**
 * React Native creates Android views ahead of the commit that mounts them. When a newer render
 * replaces that one, it queues the unused view's removal, which can run after the same tag was
 * mounted. Sending a photo hit this: "Unable to find parentView for tag", then a blank app.
 */
module.exports = function withAndroidNoViewPreallocation(config) {
  return withMainApplication(config, (config) => {
    config.modResults.contents = disableViewPreallocation(config.modResults.contents);
    return config;
  });
};
module.exports.disableViewPreallocation = disableViewPreallocation;
