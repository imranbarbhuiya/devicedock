package app.devicedock.example;

import android.app.Activity;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Keeps a name, and says which copy it is. */
public class MainActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    SharedPreferences saved = getSharedPreferences("example", MODE_PRIVATE);
    LinearLayout layout = new LinearLayout(this);
    layout.setOrientation(LinearLayout.VERTICAL);
    layout.setPadding(40, 200, 40, 40);
    TextView title = new TextView(this);
    title.setText(getPackageName());
    TextView greeting = new TextView(this);
    greeting.setText("Saved: " + saved.getString("name", "nobody"));
    EditText field = new EditText(this);
    field.setHint("Name");
    Button button = new Button(this);
    button.setText("Save");
    button.setOnClickListener(
        view -> {
          saved.edit().putString("name", field.getText().toString()).commit();
          greeting.setText("Saved: " + field.getText());
        });
    layout.addView(title);
    layout.addView(greeting);
    layout.addView(field);
    layout.addView(button);
    setContentView(layout);
  }
}
