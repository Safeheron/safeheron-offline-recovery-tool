// Builds an unsigned macOS universal dmg for testing and archives it. It does not sign or notarize,
// and it is not the reproducible build: use scripts/build-reproducible.sh for that.
//
// Needs a macOS agent with Xcode, Node 22 or later and rustup.

// sh steps do not read shell profiles, so load nvm (its default Node) and cargo here if present
def ciSh(String script) {
  sh """
    set +x
    [ ! -r "\$HOME/.nvm/nvm.sh" ] || . "\$HOME/.nvm/nvm.sh" || true
    [ ! -r "\$HOME/.cargo/env" ] || . "\$HOME/.cargo/env"
    set -eux
    ${script}
  """
}

pipeline {
  agent { label 'macos' }

  options {
    buildDiscarder(logRotator(numToKeepStr: '10', artifactNumToKeepStr: '10'))
    disableConcurrentBuilds()
    timeout(time: 60, unit: 'MINUTES')
  }

  parameters {
    string(name: 'BRANCH', defaultValue: 'main', trim: true, description: 'Branch to build')
  }

  environment {
    HUSKY = '0'
    // Makes the Tauri bundler skip the Finder step that lays out the dmg window, which needs a
    // logged-in desktop session
    CI = 'true'
  }

  stages {
    stage('Prepare') {
      steps {
        // The workspace is reused; drop the previous dmg so it cannot be archived again
        sh 'git clean -ffdx'
        script {
          def commit = sh(returnStdout: true, script: 'git rev-parse --short HEAD').trim()
          currentBuild.description = "${params.BRANCH} @ ${commit}"
        }
        ciSh '''
          ./scripts/check-build-env.sh
          npm ci --no-audit --no-fund
        '''
      }
    }

    stage('Build') {
      steps {
        ciSh '''
          npx tauri build --target universal-apple-darwin
          shasum -a 256 src-tauri/target/universal-apple-darwin/release/bundle/dmg/*.dmg
        '''
      }
    }
  }

  post {
    success {
      archiveArtifacts artifacts: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg/*.dmg', fingerprint: true
    }
  }
}
