pipeline {
  agent any

  stages {
    stage('Install') {
      steps {
        sh 'npm ci'
      }
    }
    stage('Lint & Typecheck & Build') {
      steps {
        sh 'npm run lint'
        sh 'npm run build'
      }
    }
    stage('Test') {
      steps {
        sh 'npm test'
        sh 'npm run test:ui'
      }
    }
    stage('Docker Build') {
      steps {
        sh 'docker build -t forgecore-platform:${BUILD_NUMBER} .'
      }
    }
  }
}
