import { Component } from '@angular/core'
import { bootstrapApplication } from '@angular/platform-browser'

@Component({
  selector: 'app-root',
  standalone: true,
  template: '<h1>ok angular</h1>',
})
class App {}

bootstrapApplication(App)
