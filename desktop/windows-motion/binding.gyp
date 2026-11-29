{
  "targets": [{
    "target_name": "motion",
    "sources": ["motion.cpp"],
    "defines": ["NOMINMAX", "WIN32_LEAN_AND_MEAN", "NAPI_VERSION=8"],
    "defines!": ["_HAS_EXCEPTIONS=0"],
    "libraries": ["windowsapp.lib", "CoreMessaging.lib", "user32.lib", "windowscodecs.lib", "d3d11.lib"],
    "msvs_settings": {
      "VCCLCompilerTool": {
        "ExceptionHandling": 1,
        "AdditionalOptions": ["/std:c++20", "/utf-8"]
      }
    }
  }]
}
